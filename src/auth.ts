import type { AuthRequest } from "@cloudflare/workers-oauth-provider";
import { logEvent } from "./log.js";
import type { Env, OAuthProps } from "./types.js";

const STATE_PREFIX = "oauth_state:";
const STATE_TTL_SECONDS = 600;
const LABEL_PATTERN = /^[a-z0-9][a-z0-9-]{0,31}$/;

interface StoredOAuthState {
  authRequest: AuthRequest;
  agentLabel: string;
}

function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function normalizeLabel(raw: string | null): string {
  const cleaned = (raw ?? "").trim().toLowerCase();
  if (!cleaned) return "default";
  if (!LABEL_PATTERN.test(cleaned)) {
    throw new Error(
      "Agent label must be 1-32 lowercase letters, numbers, or hyphens.",
    );
  }
  return cleaned;
}

function renderApprovalPage(clientName: string, actionUrl: string): Response {
  const safeClient = escapeHtml(clientName);
  const safeAction = escapeHtml(actionUrl);
  const html = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Authorize Phobos</title>
  <style>
    body { font-family: system-ui, sans-serif; max-width: 420px; margin: 12vh auto; padding: 0 20px; color: #111827; }
    h1 { font-size: 1.4rem; margin-bottom: 0.4rem; }
    p { color: #4b5563; line-height: 1.5; }
    label { display: block; font-size: 0.9rem; font-weight: 600; margin-top: 1.2rem; }
    input { width: 100%; box-sizing: border-box; padding: 10px 12px; margin-top: 6px; border: 1px solid #d1d5db; border-radius: 8px; font-size: 1rem; }
    button { width: 100%; margin-top: 1rem; padding: 11px 14px; border: 0; border-radius: 8px; background: #111827; color: #fff; font-size: 1rem; font-weight: 600; cursor: pointer; }
  </style>
</head>
<body>
  <h1>Connect to Phobos</h1>
  <p><strong>${safeClient}</strong> wants to connect using your GitHub account.</p>
  <form method="post" action="${safeAction}">
    <label for="agent_label">Agent label (optional)</label>
    <input id="agent_label" name="agent_label" placeholder="default (e.g. cursor, reviewer)" maxlength="32" />
    <button type="submit">Continue with GitHub</button>
  </form>
</body>
</html>`;

  return new Response(html, {
    headers: { "Content-Type": "text/html; charset=utf-8" },
  });
}

function getClientIp(request: Request): string {
  return request.headers.get("CF-Connecting-IP") ?? "local";
}

async function checkAuthRateLimit(request: Request, env: Env): Promise<Response | null> {
  const { success } = await env.AUTH_RATE_LIMITER.limit({
    key: getClientIp(request),
  });
  if (!success) {
    const url = new URL(request.url);
    logEvent("auth_rate_limited", { route: url.pathname, status: 429 });
    return Response.json({ error: "Rate limit exceeded" }, { status: 429 });
  }
  return null;
}

function generateState(): string {
  const bytes = new Uint8Array(24);
  crypto.getRandomValues(bytes);
  return [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
}

async function handleAuthorize(request: Request, env: Env): Promise<Response> {
  const limited = await checkAuthRateLimit(request, env);
  if (limited) return limited;

  const authRequest = await env.OAUTH_PROVIDER.parseAuthRequest(request);
  const clientInfo = await env.OAUTH_PROVIDER.lookupClient(authRequest.clientId);
  const clientName = clientInfo?.clientName ?? authRequest.clientId;

  if (request.method === "GET") {
    const url = new URL(request.url);
    return renderApprovalPage(clientName, `${url.pathname}${url.search}`);
  }

  if (request.method !== "POST") {
    return Response.json({ error: "Method Not Allowed" }, { status: 405 });
  }

  if (!env.GITHUB_CLIENT_ID || !env.GITHUB_CLIENT_SECRET) {
    return Response.json(
      { error: "GitHub OAuth is not configured on this server" },
      { status: 500 },
    );
  }

  const form = await request.formData();
  let agentLabel: string;
  try {
    agentLabel = normalizeLabel(form.get("agent_label")?.toString() ?? null);
  } catch (err) {
    return Response.json(
      { error: err instanceof Error ? err.message : "Invalid agent label" },
      { status: 400 },
    );
  }

  const state = generateState();
  const payload: StoredOAuthState = { authRequest, agentLabel };
  await env.OAUTH_KV.put(`${STATE_PREFIX}${state}`, JSON.stringify(payload), {
    expirationTtl: STATE_TTL_SECONDS,
  });

  const callbackUrl = new URL("/callback", request.url).toString();
  const githubUrl = new URL("https://github.com/login/oauth/authorize");
  githubUrl.searchParams.set("client_id", env.GITHUB_CLIENT_ID);
  githubUrl.searchParams.set("redirect_uri", callbackUrl);
  githubUrl.searchParams.set("scope", "read:user");
  githubUrl.searchParams.set("state", state);

  return Response.redirect(githubUrl.toString(), 302);
}

async function exchangeGitHubCode(
  code: string,
  redirectUri: string,
  env: Env,
): Promise<string> {
  const tokenRes = await fetch("https://github.com/login/oauth/access_token", {
    method: "POST",
    headers: {
      Accept: "application/json",
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      client_id: env.GITHUB_CLIENT_ID,
      client_secret: env.GITHUB_CLIENT_SECRET,
      code,
      redirect_uri: redirectUri,
    }),
  });

  if (!tokenRes.ok) {
    throw new Error("Failed to exchange GitHub authorization code");
  }

  const tokenData = (await tokenRes.json()) as { access_token?: string };
  if (!tokenData.access_token) {
    throw new Error("GitHub did not return an access token");
  }

  const userRes = await fetch("https://api.github.com/user", {
    headers: {
      Authorization: `Bearer ${tokenData.access_token}`,
      Accept: "application/vnd.github+json",
      "User-Agent": "phobos-mcp",
    },
  });

  if (!userRes.ok) {
    throw new Error("Failed to fetch GitHub user profile");
  }

  const user = (await userRes.json()) as { login?: string };
  if (!user.login) {
    throw new Error("GitHub profile missing login");
  }

  return user.login.toLowerCase();
}

async function handleCallback(request: Request, env: Env): Promise<Response> {
  const limited = await checkAuthRateLimit(request, env);
  if (limited) return limited;

  const url = new URL(request.url);
  const code = url.searchParams.get("code");
  const state = url.searchParams.get("state");

  if (!code || !state) {
    return Response.json(
      { error: "Missing code or state parameter" },
      { status: 400 },
    );
  }

  const stateKey = `${STATE_PREFIX}${state}`;
  const rawState = await env.OAUTH_KV.get(stateKey);
  if (!rawState) {
    return Response.json({ error: "Invalid or expired OAuth state" }, { status: 400 });
  }
  await env.OAUTH_KV.delete(stateKey);

  const stored = JSON.parse(rawState) as StoredOAuthState;
  const redirectUri = new URL("/callback", request.url).toString();
  const githubLogin = await exchangeGitHubCode(code, redirectUri, env);

  const agentId = `gh:${githubLogin}:${stored.agentLabel}`;
  const userId = `gh-${githubLogin}-${stored.agentLabel}`;
  const props: OAuthProps = { agentId, githubLogin };

  const { redirectTo } = await env.OAUTH_PROVIDER.completeAuthorization({
    request: stored.authRequest,
    userId,
    metadata: { label: stored.agentLabel, github_login: githubLogin },
    scope: stored.authRequest.scope,
    props,
  });

  logEvent("oauth_login", {
    github_login: githubLogin,
    agent_id: agentId,
    label: stored.agentLabel,
  });

  return Response.redirect(redirectTo, 302);
}

export const authHandler: ExportedHandler<Env> = {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);

    if (url.pathname === "/health") {
      return Response.json({ ok: true, service: "phobos" });
    }

    if (url.pathname === "/authorize") {
      return handleAuthorize(request, env);
    }

    if (url.pathname === "/callback") {
      return handleCallback(request, env);
    }

    return Response.json({ error: "Not Found" }, { status: 404 });
  },
};
