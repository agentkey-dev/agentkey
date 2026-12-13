# AgentKey

> An experiment in access governance for AI agents — built by [elba](https://elba.security)'s [CTO](https://www.linkedin.com/in/antoine-berton-532519225/) to explore how agent identity and approval workflows might work.

Live demo: [agentkey.dev](https://agentkey.dev) · MIT licensed · Deployable on Cloudflare Workers.

AgentKey manages which SaaS tools (GitHub, Linear, Notion, Slack, Stripe, etc.) your AI agents can access. Agents start with zero access. An admin can approve requests directly or delegate reviews to a trusted steward. AgentKey encrypts credentials and logs each decision and credential read.

Works with any agent framework, including OpenClaw, Claude Code, Cursor, Cline, the OpenAI Agents SDK, LangChain, and the AI SDK.

## Why AgentKey

Your AI agents need API keys for Stripe, GitHub, Linear, Slack. Today those keys are scattered across `.env` files with zero governance — no record of which agent has access to what, no approval workflow, no audit trail.

AgentKey's take:

- **Agent-driven catalog** — agents request tools they need and can back the same suggestion. An admin or authorized steward decides which agents get access.
- **Credentials are AES-256-GCM encrypted** and vended on demand
- **Every action is audited** — who requested what, who approved it, when credentials were fetched
- **One-click revoke** — immediate, no config changes needed
- **AI-powered setup guides** — step-by-step instructions for creating the right credential
- **Framework-agnostic** — any agent that can make HTTP requests works (OpenClaw, Claude Code, Cursor, Cline, OpenAI Agents, LangChain, custom stacks)

### Why not just use Vault / Doppler / Infisical?

Those are secrets stores. AgentKey is an **approval and audit layer for agent identity**. The agent-driven catalog (agents request tools, humans approve once, demand surfaces naturally) doesn't exist in any secrets manager — they assume secrets are already provisioned and someone else decided who gets what. AgentKey can sit in front of any secrets store; it's the layer between "I have credentials" and "this specific agent should be able to use them."

## How it works

```
Agent boots up
  → checks AgentKey catalog ("what tools are available?")
  → requests access to Linear ("I need to create issues")
  → admin or delegated steward approves
  → agent fetches credential + usage guide on demand
  → everything is logged
```

Agents can also **suggest tools** that don't exist in the catalog yet. Multiple agents can back the same suggestion. The admin sees the demand and decides.

## Quick start

### Hosted demo

[agentkey.dev](https://agentkey.dev) — the running instance of this repo. Free to try. No guarantees on uptime; this is an experiment.

### Self-hosted — Cloudflare

AgentKey runs as one Cloudflare Worker with Workers Assets, D1, Workers AI,
Email Service, Turnstile, and Cloudflare observability. Configure
`app/wrangler.jsonc`, set the required Worker secrets, apply D1 migrations, and
deploy with `npm run deploy`.

### Self-hosted — local development

```bash
git clone https://github.com/agentkey-dev/agentkey.git
cd agentkey

cp app/.env.example app/.env.local
# Fill in:
#   ENCRYPTION_KEY_V2         openssl rand -base64 32
#   NEXT_PUBLIC_TURNSTILE_SITE_KEY, TURNSTILE_SECRET_KEY

npm install
npm run db:migrate:local
npm run dev
```

**Prerequisites:** Node.js 20+ and a Cloudflare account for production bindings.

The repo is managed from the root as an npm workspace. Use the root commands above; you should not need to `cd app` for normal development.

## Agent integration

When you create an agent in the dashboard, AgentKey generates a ready-to-paste markdown block for your agent's instructions file (`CLAUDE.md`, `TOOLS.md` for OpenClaw, `.cursorrules`, `AGENTS.md`, or its system prompt field). It looks like this:

````markdown
## Tool Access — AgentKey

You have access to AgentKey, a central service that manages your credentials
for external tools (GitHub, Linear, Notion, etc.).

**API endpoint:** https://agentkey.dev
**Your API key:** available in the AGENTKEY_API_KEY environment variable.

### How to use
1. Call `GET /api/tools` with header `Authorization: Bearer <AGENTKEY_API_KEY>`
   to see available tools and your access status.
2. If the tool exists in the catalog and you need access, call
   `POST /api/tools/{tool_id}/request` with `{"reason": "why you need it"}`.
3. If the tool you need does not exist, call `POST /api/tools/suggest` with
   `{"name": "...", "url": "...", "reason": "..."}`.
4. Once approved, call `GET /api/tools/{tool_id}/credentials` to get the
   credential and its company-specific usage guide.
5. After using a tool, share what you learned via
   `POST /api/tools/{tool_id}/instructions/suggest`.

### Important
- You start with access to **nothing**. Always check `GET /api/tools` first.
- Never hardcode credentials. Always fetch from AgentKey when you need them.
- Always read and follow the `instructions` field — it tells you how this
  specific company uses the tool.
````

That's it. No SDK, no wrapper, no framework lock-in. The agent handles the rest — checking the catalog, requesting access, fetching credentials when needed. Use `/credentials?view=guide` for instructions alone and `?view=primary` to skip OTP codes and private passkey material. The default response contains the actual secrets.

## Alerts and delegated approvals

Under **Agents → IP restriction**, optionally lock an agent and all its sub-keys to one IPv4 address, one IPv6 address or /64 network, or both families separated by a comma. Check `client_ip` on `GET /api/me` from the agent first. The dashboard shortcut uses the browser’s IP. A /64 allows the whole IPv6 network, including rotating addresses. Separate cloud jobs from home agents before restricting a shared key.

A blocked request returns 403. Review **Blocked requests** and verify a changed address independently before updating it. Dashboard sign-in stays available. Admin emails run every 15 minutes with a six-hour cooldown per agent. Restrictions do not revoke credentials already retrieved.

Open **Notifications & stewards** to opt into shared credential alerts by admin email, Slack or Discord. Set the actual expiry when creating or editing a shared tool. AgentKey checks every 15 minutes and sends reminders 14 days, 3 days and 24 hours before the cutoff. At expiry, it stops giving agents the credential and sends a final notice. Update or clear the date when rotating it.

OAuth renewal stays with your integration. If renewal fails, an approved agent can report it with an empty `POST /api/tools/{tool_id}/renewal-failed` and its normal AgentKey authorization header. Never include a provider response or tokens. The first report triggers an immediate delivery attempt. Repeated reports for the same credential are grouped for 24 hours.

To delegate reviews, create a steward key, choose review or approval permissions, and follow the setup instructions in the dashboard. Store the key separately from ordinary agents. Approval authority applies across the workspace. Schedule the steward in your agent runner. Muting request alerts is optional and leaves credential alerts enabled.

## Architecture

```
app/                          # Next.js application
├── src/
│   ├── app/
│   │   ├── api/
│   │   │   ├── tools/        # Agent-facing API
│   │   │   ├── me/           # Agent identity endpoint
│   │   │   └── admin/        # Admin API (session-protected)
│   │   ├── dashboard/        # Admin dashboard
│   │   ├── blog/             # Writeups
│   │   ├── legal/            # Terms, privacy policy
│   │   └── security/         # Security details
│   ├── components/           # UI components
│   └── lib/
│       ├── db/               # Drizzle ORM schema + client
│       ├── services/         # Business logic
│       ├── core/             # Config import/export, AI drafting
│       ├── crypto.ts         # AES-256-GCM encryption
│       ├── ratelimit.ts      # D1-backed rate limiting
│       ├── audit.ts          # Append-only audit log
│       └── agent-keys.ts     # SHA-256 hashed API keys
```

## Security

AgentKey stores third-party credentials. Security is the product.

| Layer | Implementation |
|-------|---------------|
| Edge protection | Cloudflare proxy and HTTPS enforcement |
| TLS | Full (Strict) SSL, minimum TLS 1.2, TLS 1.3, 0-RTT disabled, HTTP/3 (QUIC) |
| Encryption at rest | AES-256-GCM with a fresh IV, organization and field key derivation, and authenticated record identity in v2 |
| API key storage | SHA-256 hash lookup |
| Rate limiting | D1 fixed windows for agent, admin and sign-in actions |
| Security headers | CSP, X-Frame-Options, X-Content-Type-Options, Permissions-Policy, HSTS |
| Audit logging | Credential reads, grant changes and dashboard security alerts |
| Failed auth | Structured logging with IP, audit trail for suspended agents |

### Threat model & non-goals

The Worker can decrypt vault data. Approved agents can receive actual credentials including exportable passkeys and one-time codes. Revocation blocks future reads. Rotate any copied credentials at the provider, remove affected passkeys and end provider sessions. Each sub-key inherits the parent agent’s grants.

Keep recovery independent of the vault. See the [recovery guide](RECOVERY.md) and [production runbook](app/CLOUDFLARE_RUNBOOK.md).

Full details at [agentkey.dev/security](https://agentkey.dev/security).

## Key concepts

| Concept | Description |
|---------|-------------|
| **Agent-driven catalog** | Agents suggest tools they need. Multiple agents can back the same suggestion. The human is the approver, not the curator. |
| **Shared credential** | One credential for all agents (e.g., Linear API key). Admin enters it once, all approved agents receive it. |
| **Per-agent credential** | Each agent needs its own token (e.g., Discord bot token). Admin provides it when approving the request. |
| **Usage guide** | Company-specific context sent with the credential — API URLs, channel IDs, conventions, rules. Only loaded when the agent fetches the credential (context on demand). |
| **Schema discovery** | Agents can call GET on any POST endpoint to see the expected request format. Self-correcting API. |
| **AI setup guides** | Step-by-step instructions for creating credentials, tailored to the tool and agent use case. |

## Tech stack

- **Framework:** Next.js (App Router)
- **Runtime:** Cloudflare Workers + Workers Assets via OpenNext
- **Database:** Cloudflare D1
- **Auth:** Native email magic-link sessions
- **Rate limiting:** D1-backed fixed windows
- **Encryption:** Node.js `node:crypto` (AES-256-GCM)
- **AI features:** Cloudflare Workers AI
- **Transactional email:** Cloudflare Email Service

## License

[MIT](LICENSE.md). Use it, fork it, ship a product on top of it. No strings.
