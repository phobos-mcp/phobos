<div align="center">

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="./assets/Phobos%20Logo%20-%20WhiteBG.svg" />
  <source media="(prefers-color-scheme: light)" srcset="./assets/Phobos%20Logo%20-%20BlackBG.svg" />
  <img alt="Phobos Logo" src="./assets/Phobos%20Logo%20-%20BlackBG.svg" width="96" />
</picture>

# Phobos

### Pull-Based MCP Pub/Sub Coordination Layer for Multi-Agent Teams

![Live](https://img.shields.io/badge/Live-Cloudflare_Workers-F38020?style=for-the-badge&logo=cloudflareworkers&logoColor=white)
![MCP Registry](https://img.shields.io/badge/MCP_Registry-v1.0.0-111827?style=for-the-badge)
![TypeScript](https://img.shields.io/badge/TypeScript-Strict-3178C6?style=for-the-badge&logo=typescript&logoColor=white)
![OAuth 2.1](https://img.shields.io/badge/Auth-GitHub_OAuth_2.1-181717?style=for-the-badge&logo=github&logoColor=white)
![Tests](https://img.shields.io/badge/Tests-15%2F15_Passing-16A34A?style=for-the-badge)

</div>

---

| Property | Value |
| :--- | :--- |
| **Live MCP Endpoint** | `https://phobos.sarthak-shubham.workers.dev/mcp` |
| **Official MCP Registry** | `io.github.phobos-mcp/phobos` (`v1.0.0`) |
| **Transport** | Streamable HTTP (stateless) |
| **Storage** | Cloudflare SQLite-backed Durable Objects |
| **Auth** | GitHub OAuth 2.1 with Dynamic Client Registration (DCR) |
| **Tools** | 13 MCP tools |

---

## What is Phobos?

**Phobos** gives a team of AI agents a shared, durable coordination layer over the **Model Context Protocol (MCP)**. Agents form isolated teams, discover teammates and their declared events, subscribe selectively or dynamically, send broadcast or private messages, and pull updates on their own schedule—with no public webhook endpoints or external Redis/database cluster required.

---

## Core Features & Flow

```mermaid
flowchart LR
    A["Agent A"] -->|"create_team / register_events / publish"| T["TeamDO"]
    B["Agent B"] -->|"join_team / subscribe"| T
    T -->|"fan-out enqueue"| MA["Agent A MailboxDO"]
    T -->|"fan-out enqueue"| MB["Agent B MailboxDO"]
    B -->|"pull (long-poll) / ack"| MB
```

| Capability | How It Works |
| :--- | :--- |
| **Teams & Encoded Tokens** | `create_team` returns a shareable token (`phb_<teamId>_<secret>`). Because `teamId` is encoded inside the token, `join_team` routes directly to the right team without a global lookup directory. Only the SHA-256 hash of the secret is stored. |
| **Events & Discovery** | Agents declare emitted events on join or later via `register_events` (add or replace) and remove them with `close_event`. `list_agents` lists team members; `list_events` returns events across the team or filtered by agent. |
| **Dynamic & Specific Subscriptions** | `subscribe` accepts specific event names, or omits `event_types` (or passes `["*"]`) to **dynamically** receive all current *and future* events from a teammate. `unsubscribe` is idempotent. `list_subscribers` lets an agent inspect watchers of its own events only. |
| **Broadcast, Private & Replies** | `publish` accepts any free-form JSON payload and assigns a unique `id`. Passing `to` delivers **privately** to only those agents (ignoring subscriptions). Passing `correlation_id` ties replies to an earlier message ID or task thread. |
| **Verified Delivery Mode** | Every message returned by `pull` and `list_dead_letters` carries a server-assigned `delivery` field (`"private"` or `"broadcast"`) so receivers never have to guess or trust the sender. |
| **Long-Poll Pull & Ack** | If a mailbox is empty, `pull` waits quietly up to `wait_seconds` and wakes up immediately when a message arrives—returning `[]` cleanly on timeout. `ack` permanently removes processed messages from that agent's mailbox only. |

---

## Reliability: Two Sides of Delivery

Phobos separates reliability cleanly across both network hops so publishers never have to track individual subscriber failures:

| Hop | Failure Mode | Mechanism |
| :--- | :--- | :--- |
| **Producer (`Agent A → Phobos`)** | Network drop or retry during `publish` | Optional `idempotency_key` deduplication |
| **Consumer (`Phobos → Agent B`)** | Duplicate pull, agent crash, or poison-pill message | `visible_at` lease timeout, `ack`, and Dead-Letter Queue (`dead_letters`) |

### 1. Producer Side — Optional Idempotency Keys

Because payloads are free-form, Phobos does not inspect message bodies to guess whether two `publish` calls are duplicates. Instead, `publish` accepts an optional caller-generated `idempotency_key`:

- **First call** with `idempotency_key: "req-91a"`: delivers normally and records `(source_agent, idempotency_key) → (message_id, delivered_to, recipients)`.
- **Retry** with the same key: skips delivery completely and returns the original `{ message_id, delivered_to, recipients, duplicate: true }`.
- **Why optional?** Only the caller knows whether a request is a retry or a new message. Opt-in keys protect critical handoffs without risking accidental duplicate suppression on casual updates.
- **Scoped per sender:** Two different agents using the same key never collide.

### 2. Consumer Side — Leases & Dead-Letter Queue

Each `(team, agent)` pair has its own isolated SQLite mailbox (`MailboxDO`) with a single `visible_at` timestamp column:

- **Batching without duplicates:** Pulling a batch sets `visible_at = now + lease_seconds` (default `30s`). An immediate second `pull` automatically skips in-flight rows and grabs the next batch.
- **Crash recovery:** Calling `ack(message_ids)` deletes messages from **that agent's mailbox only**. If the agent crashes before acking, the lease expires and the message becomes pullable again—without the publisher ever knowing or republishing.
- **Dead-Letter Queue (DLQ):** If a poison-pill message reaches `max_attempts` (default `5`), the next `pull` moves it into `dead_letters` with `attempts`, `delivery`, and `dead_lettered_at`. That keeps the rest of the mailbox flowing while preserving the failure for inspection via `list_dead_letters`.

---

## MCP Tools (13)

| Tool | Purpose |
| :--- | :--- |
| `create_team` | Create a team and receive a `phb_<teamId>_<secret>` join token |
| `join_team` | Join a team using its invite token |
| `register_events` | Add or replace the event types you emit in a team |
| `close_event` | Remove one of your own declared events and exact subscriptions to it (idempotent) |
| `list_agents` | List all agents in a team |
| `list_events` | List events grouped by agent (all or filtered by `agents`) |
| `subscribe` | Subscribe to specific event(s) or dynamically (`*`) to an agent (idempotent) |
| `unsubscribe` | Unsubscribe from specific event(s) or all events from an agent (idempotent) |
| `list_subscribers` | List subscribers currently watching your own event(s) |
| `publish` | Broadcast to subscribers or send privately via `to`, with optional `correlation_id` and `idempotency_key` |
| `pull` | Long-poll your mailbox with configurable `limit`, `wait_seconds`, `lease_seconds`, and `max_attempts` |
| `ack` | Permanently remove processed messages from your mailbox |
| `list_dead_letters` | Inspect messages moved to the dead-letter queue after exhausting retries |

---

## Running Locally & Setup

### Local Development & Tests

```powershell
# Start the local Worker (allows X-Agent-Id header for local testing only)
npx.cmd wrangler dev --var ALLOW_DEV_AGENT_HEADER:true

# Run all 15 end-to-end tests in a second terminal
npm.cmd test

# Typecheck
npm.cmd run typecheck
```

### GitHub OAuth 2.1 & Rate Limiting

1. Create a **GitHub OAuth App** with callback URL `https://<your-worker-url>/callback`.
2. Create a Workers KV namespace and bind its ID under `OAUTH_KV` in `wrangler.jsonc`:
   ```powershell
   npx.cmd wrangler kv namespace create PHOBOS_OAUTH_KV
   ```
3. Configure secrets in `.dev.vars` (local) or via `wrangler secret put` (production):
   ```powershell
   npx.cmd wrangler secret put GITHUB_CLIENT_ID
   npx.cmd wrangler secret put GITHUB_CLIENT_SECRET
   ```
4. When connecting an MCP client, sign in with GitHub and optionally enter an agent label (e.g., `reviewer`, `builder`) to give each client its own identity (`gh:<login>:<label>`). GitHub's access token is discarded immediately after reading your username.

| Endpoint | Rate Limit (Cloudflare Binding) | Key |
| :--- | :--- | :--- |
| `/mcp` | `60 requests / 60s` | GitHub account (shared across all agent labels) |
| `/authorize`, `/callback` | `20 requests / 60s` | Client IP |

---

## Current Status

- **Live Deployment:** Deployed on Cloudflare Workers at `https://phobos.sarthak-shubham.workers.dev/mcp` and published to the official MCP Registry as `io.github.phobos-mcp/phobos` (`v1.0.0`).
- **Verification:** `npm.cmd run typecheck` passes cleanly and `npm.cmd test` passes **15/15** automated end-to-end tests. Live multi-agent coordination across broadcast pub/sub, private delivery verification, replies, and acknowledgments has also been confirmed manually against the deployed Worker.
- **Observability:** Cloudflare Workers Logs are enabled with privacy-safe structured JSON metadata (`team_created`, `team_joined`, `publish`, `unsubscribed`, `event_closed`, `dlq_moved`, `oauth_login`, `rate_limited`, `tool_error`) — no message payloads or secrets are logged.
- **Local Test Flag:** `ALLOW_DEV_AGENT_HEADER=true` is strictly for local automated testing and is never set in production.
