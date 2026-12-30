import { OAuthProvider } from "@cloudflare/workers-oauth-provider";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { authHandler } from "./auth.js";
import { logEvent } from "./log.js";
import { createPhobosMcpServer } from "./mcp.js";
import type { Env, OAuthProps } from "./types.js";

export { MailboxDO } from "./do/mailbox.js";
export { TeamDO } from "./do/team.js";

async function serveMcp(
  request: Request,
  env: Env,
  agentId: string,
  rateLimitKey: string,
): Promise<Response> {
  const { success } = await env.MCP_RATE_LIMITER.limit({ key: rateLimitKey });
  if (!success) {
    logEvent("mcp_rate_limited", { key: rateLimitKey, agent_id: agentId });
    return Response.json({ error: "Rate limit exceeded" }, { status: 429 });
  }

  const transport = new WebStandardStreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
    enableJsonResponse: true,
  });

  const server = createPhobosMcpServer(env, agentId);
  await server.connect(transport);
  return transport.handleRequest(request);
}

const mcpApiHandler = {
  async fetch(
    request: Request,
    env: Env,
    ctx: ExecutionContext,
  ): Promise<Response> {
    const props = ctx.props as Partial<OAuthProps> | undefined;
    if (!props?.agentId || !props?.githubLogin) {
      logEvent("mcp_unauthorized", { reason: "missing_oauth_props" });
      return Response.json({ error: "Unauthorized" }, { status: 401 });
    }
    return serveMcp(request, env, props.agentId, props.githubLogin);
  },
};

const providers = new Map<string, OAuthProvider<Env>>();

function getOAuthProvider(resource: string): OAuthProvider<Env> {
  let provider = providers.get(resource);
  if (!provider) {
    provider = new OAuthProvider<Env>({
      apiRoute: "/mcp",
      apiHandler: mcpApiHandler,
      defaultHandler: authHandler,
      authorizeEndpoint: "/authorize",
      tokenEndpoint: "/oauth/token",
      clientRegistrationEndpoint: "/oauth/register",
      resourceMetadata: {
        resource,
      },
    });
    providers.set(resource, provider);
  }
  return provider;
}

export default {
  async fetch(
    request: Request,
    env: Env,
    ctx: ExecutionContext,
  ): Promise<Response> {
    const url = new URL(request.url);

    if (
      url.pathname === "/mcp" &&
      env.ALLOW_DEV_AGENT_HEADER === "true" &&
      !request.headers.get("authorization")
    ) {
      const devAgentId = request.headers.get("x-agent-id")?.trim();
      if (!devAgentId) {
        return Response.json(
          { error: "Missing required X-Agent-Id header" },
          { status: 401 },
        );
      }
      return serveMcp(request, env, devAgentId, `dev:${devAgentId}`);
    }

    const resource = env.MCP_RESOURCE ?? `${url.origin}/mcp`;
    return getOAuthProvider(resource).fetch(request, env, ctx);
  },
};
