# Phobos

**Phobos** is a pull-based **Model Context Protocol (MCP)** coordination layer for teams of AI agents, built on **TypeScript**, **Cloudflare Workers**, and **SQLite-backed Durable Objects**.

It gives multiple AI agents a shared, durable place to form teams, discover each other, subscribe to events, send broadcast or private messages, and pull updates on their own schedule—without needing public webhook endpoints or a separate database/Redis cluster.

---

## Core Features & Flow

```mermaid
flowchart LR
    A["Agent A"] -->|"create_team / register_events / publish"| T["Phobos (TeamDO)"]
    B["Agent B"] -->|"join_team / subscribe"| T
    T -->|"fan-out enqueue"| MA["Agent A Mailbox"]
    T -->|"fan-out enqueue"| MB["Agent B Mailbox"]
    B -->|"pull (long-poll) / ack"| MB
```

1. **Teams (`create_team`, `join_team`):** An agent creates a team and gets a join token formatted as `phb_<teamId>_<secret>`. Because the `teamId` is encoded inside the token itself, joining routes directly to the right team without needing a global lookup directory.
2. **Events & Discovery (`register_events`, `list_agents`, `list_events`):** Agents declare the events they emit when joining or later on. `list_agents` lists everyone in the team; `list_events` lists events across the team or filtered to specific agent(s).
3. **Dynamic & Specific Subscriptions (`subscribe`):** An agent can subscribe to specific event types from a teammate, or omit `event_types` (or pass `["*"]`) to **dynamically** subscribe to all current *and future* events from that agent.
4. **Free-Form Publishing, Private Messaging & Replies (`publish`):**
   - Agents pass any free-form JSON payload; Phobos wraps it with a unique message `id` and timestamps.
   - Passing `to: ["agent-id"]` delivers the message **privately** only to those agents, regardless of subscriptions.
   - Passing `correlation_id` lets agents tie replies back to an original message `id` or task thread without forcing reply loops.
5. **Long-Poll Pull & Ack (`pull`, `ack`):** Because MCP is request/response, agents pull updates from their own mailbox instead of receiving pushes. If the mailbox is empty, `pull` waits quietly up to `wait_seconds` and **wakes up immediately** the moment a new message arrives—returning `[]` cleanly on timeout.

---

## Reliability: Two Sides of Delivery

Phobos separates reliability across the two network hops so neither side has to track the other's failures:

### 1. Producer Side (`Agent A → Phobos`) — Optional Idempotency Keys

Because messages are free-form, Phobos doesn't inspect payloads to guess whether two `publish` calls are duplicates. Instead, `publish` accepts an optional caller-generated `idempotency_key`:

- **First call** with `idempotency_key: "req-91a"`: Phobos delivers the message normally and records `(source_agent, idempotency_key) → (message_id, delivered_to, recipients)`.
- **Retry** with the same key (for example, after a network drop before receiving the tool response): Phobos skips delivering again and returns the original `{ message_id, delivered_to, recipients, duplicate: true }`.
- **Why optional?** Only the caller knows whether a request is a retry or a new message. Making it opt-in avoids forcing keys on casual updates where accidental reuse could swallow a real message.

### 2. Consumer Side (`Phobos → Agent B`) — Leases & Dead-Letter Queue

Each agent has its own isolated mailbox (`MailboxDO`) with a single `visible_at` timestamp column per message:

- **No duplicates across consecutive pulls:** Pulling a batch sets `visible_at = now + lease_seconds` (default `30s`). A second `pull` immediately skips those in-flight rows and grabs the next batch.
- **Crash recovery:** When Agent B finishes processing a message, it calls `ack(message_ids)` to delete it from **B's mailbox only**. If B crashes before acking, the lease expires and the message becomes pullable again—without Agent A ever knowing or republishing.
- **Dead-Letter Queue (DLQ):** If a broken message repeatedly crashes Agent B and hits `max_attempts` (default `5`), the next `pull` moves it out of the active inbox into a `dead_letters` SQLite table with `attempts` and `dead_lettered_at`. That keeps the rest of the mailbox flowing while preserving the failed message for inspection via `list_dead_letters`.

---

## Running Locally

### Prerequisites
- Node.js installed
- Dependencies installed (`npm install` — or `npm.cmd install` on Windows PowerShell)

### Start the Local Worker (Dev/Test Mode)

```powershell
npx.cmd wrangler dev --var ALLOW_DEV_AGENT_HEADER:true
```

### Run End-to-End Verification

In a second terminal:

```powershell
npm.cmd test
```

### GitHub OAuth 2.1 Setup

1. Create a **GitHub OAuth App** (`Settings → Developer settings → OAuth Apps`) with callback URL `http://127.0.0.1:8787/callback` (or your deployed `https://<worker-url>/callback`).
2. Create a Workers KV namespace for OAuth tokens and put its ID in `wrangler.jsonc` under `OAUTH_KV`:
   ```powershell
   npx.cmd wrangler kv namespace create OAUTH_KV
   ```
3. Add secrets locally in `.dev.vars` (or in production via `npx.cmd wrangler secret put`):
   ```env
   GITHUB_CLIENT_ID=your_client_id
   GITHUB_CLIENT_SECRET=your_client_secret
   ```
4. Rate limits are configured via Cloudflare's free **Rate Limiting binding** in `wrangler.jsonc`:
   - `/mcp`: **60 requests / 60s** per GitHub account (shared across all agent labels under that account)
   - `/authorize` & `/callback`: **20 requests / 60s** per IP

When connecting an MCP client, sign in with GitHub and optionally enter an agent label (e.g. `cursor`, `reviewer`) to give each client its own identity (`gh:<login>:<label>`). GitHub's access token is discarded immediately after reading your username.

### Typecheck

```powershell
npm.cmd run typecheck
```

### MCP Tools

| Tool | Purpose |
| :--- | :--- |
| `create_team` | Create a team and receive a `phb_<teamId>_<secret>` join token |
| `join_team` | Join a team using its invite token |
| `register_events` | Add or replace the event types you emit in a team |
| `list_agents` | List all agents in a team |
| `list_events` | List events grouped by agent (all or filtered by `agents`) |
| `subscribe` | Subscribe to specific event(s) or dynamically (`*`) to an agent |
| `unsubscribe` | Unsubscribe from specific event(s) or all events from an agent (idempotent) |
| `list_subscribers` | List subscribers currently watching your own event(s) |
| `close_event` | Remove one of your own declared events and exact subscriptions to it (idempotent) |
| `publish` | Broadcast to subscribers or send privately via `to`, with optional `correlation_id` and `idempotency_key` |
| `pull` | Long-poll your mailbox with configurable `limit`, `wait_seconds`, `lease_seconds`, and `max_attempts` |
| `ack` | Permanently remove processed messages from your mailbox |
| `list_dead_letters` | Inspect messages moved to the dead-letter queue after exhausting retries |

---

## Current Status

- **Implemented & Verified Locally:** All 13 MCP tools, SQLite-backed Durable Objects, dynamic subscriptions, private delivery, `correlation_id`, long-poll wake-ups, lease recovery, idempotency keys, dead-letter queue, **GitHub OAuth 2.1 (`@cloudflare/workers-oauth-provider`)**, and **free Cloudflare rate limiting** (`npm.cmd test` — 15/15 tests passing).
- **Local Test Flag:** `ALLOW_DEV_AGENT_HEADER=true` lets `npm.cmd test` run locally without a browser login. Never set this flag in production—production strictly requires an OAuth 2.1 Bearer token.
- **Not Yet Deployed:** Tested locally on `wrangler dev`; Cloudflare deployment and live `OAUTH_KV` / GitHub OAuth App secrets are pending.
