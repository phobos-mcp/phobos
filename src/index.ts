import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { createPhobosMcpServer } from "./mcp.js";
import type { Env } from "./types.js";

export { MailboxDO } from "./do/mailbox.js";
export { TeamDO } from "./do/team.js";

function getAgentId(request: Request): string | null {
  const header = request.headers.get("x-agent-id")?.trim();
  if (!header) return null;
  return header;
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);

    if (url.pathname === "/health") {
      return Response.json({ ok: true, service: "phobos" });
    }

    if (url.pathname === "/mcp") {
      const agentId = getAgentId(request);
      if (!agentId) {
        return Response.json(
          { error: "Missing required X-Agent-Id header" },
          { status: 401 },
        );
      }

      const transport = new WebStandardStreamableHTTPServerTransport({
        sessionIdGenerator: undefined,
        enableJsonResponse: true,
      });

      const server = createPhobosMcpServer(env, agentId);
      await server.connect(transport);
      return transport.handleRequest(request);
    }

    return Response.json({ error: "Not Found" }, { status: 404 });
  },
};
