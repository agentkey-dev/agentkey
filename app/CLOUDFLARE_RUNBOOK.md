# Cloudflare Production Runbook

AgentKey runs on one production Cloudflare environment. Do not create a
persistent staging app; use local D1, `wrangler deploy --dry-run`, and
production smoke checks.

## Deploy

1. Run `npm run lint --workspace app`.
2. Run `npm test --workspace app`.
3. Run `npm run build --workspace app`.
4. Run `cd app && npx wrangler types ./cloudflare-env.d.ts --check --env-file /dev/null`.
5. Run `cd app && APP_URL=https://agentkey.dev npx opennextjs-cloudflare build`.
6. Run `cd app && APP_URL=https://agentkey.dev npx wrangler deploy --dry-run`.
7. Deploy with `npm run deploy --workspace app`.
8. Run `npm run smoke:production --workspace app`.

## D1 Migration

Generate migrations with `npm run db:generate --workspace app`, review the SQL,
then apply with `npm run db:migrate --workspace app`. Before destructive changes,
take a D1 backup or confirm D1 Time Travel coverage.

## Secret Rotation

The current deployment uses `VAULT_MODE=v2` and the Worker secrets
`ENCRYPTION_KEY_V2`, `NEXT_PUBLIC_BRANDFETCH_CLIENT_ID`,
`NEXT_PUBLIC_TURNSTILE_SITE_KEY` and `TURNSTILE_SECRET_KEY`. Never overwrite
a vault key in place. Use a fresh version identifier, a mixed reader and a
verified backup. Rotate individual tool credentials through the application.

### Upgrading an existing unversioned installation

1. Follow [recovery](../RECOVERY.md) to escrow the legacy key, generate
   and escrow an independent random v2 key, then take and verify a snapshot.
   Confirm a Time Travel bookmark. Verify ownership of the pinned D1 database.
2. Install `ENCRYPTION_KEY_V2` via protected standard input. Keep the existing
   `ENCRYPTION_KEY`. Deploy the new Worker with `VAULT_MODE=mixed` and
   migration 0004. In mixed mode all new writes use v2 and both formats are
   readable. Confirm normal service before re-encryption. Record this version
   as the rollback floor. Older versions cannot read new ciphertext.
3. From the repository root run `node scripts/vault-rotate.mjs check` with
   a protected pipe feeding a JSON object with fields `legacy` and `v2`.
   Use the same input for `apply-mixed` after confirming the counts and the
   backup. The script authenticates every field before any write, compares
   each old ciphertext during update and verifies the entire result. On a
   conflict keep mixed mode, check again, then resume. It prints counts only.
4. Run `node scripts/vault-rotate.mjs check-v2` with the v2 field alone.
   Verify a new encrypted snapshot and credentials on approved integrations.
   Once counts match and old requests have drained, deploy strict `v2`,
   remove the obsolete Worker binding and run the smoke suite. Retain the
   encrypted old key for older backups. Avoid re-running migration tooling
   that restores settings from a pre-upgrade copy.
5. Check the scheduled Worker every 15 minutes. Its alerts use the audit
   time index and appear in the dashboard and audit log. They never deny
   requests or change grants.

## Agent IP restrictions

Apply `0006_agent_ip_restrictions.sql` before deploying. Existing agents remain unrestricted. Keep the Worker behind Cloudflare and preserve its trusted `CF-Connecting-IP` header. Missing or invalid addresses, including the shared cross-zone Worker address, fail closed for restricted keys. Never expose a direct origin that accepts client-supplied IP headers. The 15-minute trigger checks blocked events from the past hour, retries failed admin emails and suppresses repeat delivery for six hours per agent and admin.

Once restrictions are enabled, rolling back to a build without enforcement would reopen access. Use a forward fix or suspend affected agents first.

## Credential alerts

Apply migration `0005_credential_alerts.sql` before deploying the Worker. It adds channel preferences, a delivery table and indexes. Existing workspaces start with all three channels off. The Worker uses the existing 15-minute trigger, `EMAIL`, `AUTH_EMAIL_FROM`, `APP_URL` and the configured vault bindings. Keep the migration if rolling the Worker back.

Check `credential_alert_scan_complete` in Worker logs for attempted and failed counts. The audit log records each delivery per tool, channel and stage. A failed delivery can retry after 15 minutes while its stage remains current. If a provider accepts a message and the Worker stops before recording success, the next attempt may duplicate it. An agent report starts delivery immediately and remains eligible for retry for 24 hours unless the credential rotates.

Run `npm test --workspace app` for the local D1 delivery tests. They use synthetic accounts and simulated email and webhook destinations. The preview email binding can send real mail.

## Email Sending Check

Confirm `AUTH_EMAIL_FROM` is `AgentKey <login@agentkey.dev>` in
`app/wrangler.jsonc`, then request a magic link from `/sign-in`. `APP_ENV` must
be `production` in Cloudflare. In production the app fails closed if the `EMAIL`
binding is unavailable.

After moving accounts, check `GET /accounts/{account_id}/email/sending/limits`
on the destination account. Public sign-in requires `recipient_mode` to be
`arbitrary`, which requires Workers Paid. Test delivery to a mailbox outside
the account's verified destination list, then open the link and confirm sign-in.

## Turnstile Check

Confirm `NEXT_PUBLIC_TURNSTILE_SITE_KEY` and `TURNSTILE_SECRET_KEY` are present as
Worker secrets, then submit `/sign-in` with the Turnstile widget. A missing or
invalid token must return a 400 response. Production Turnstile responses must
have action `magic_link` and hostname `agentkey.dev`.

## Auth Model

AgentKey v1 has one organization role: `admin`. Every organization member is a
full admin and can approve grants, rotate agent keys, create/delete tools, and
manage credentials. Add RBAC before inviting users who should have read-only or
limited access.

Magic-link callback GET requests only display a confirmation page. A same-origin
POST consumes the one-time token and creates the session. Authentication forms
are limited to 8 KB. Administrative mutations must supply the configured
application Origin or valid same-origin Fetch Metadata; CLI diagnostics should
send `Origin: https://agentkey.dev` when exercising those browser endpoints.

The confirmation page uses `strict-origin` in both its Referrer-Policy header
and HTML meta tag. This keeps the token out of Referer headers while preserving
the Origin on native form submissions. Do not use `no-referrer` on that page:
browsers then submit `Origin: null`, which the sign-in origin check rejects.

Worker invocation logs redact query strings because callback URLs contain login
tokens. Keep `observability.redact_query_string` enabled. Credential vending logs
include the requesting client IP and bounded user agent, never credentials.

The production application has no organization-invitation sending or acceptance
flow. A third-party invitation using the AgentKey name is not evidence that an
application membership was created; inspect its destination and the production
membership records.

## Machine API Browser Integrity Check

Cloudflare Browser Integrity Check can reject normal Python `urllib` requests
with HTTP 403 and plain text `error code: 1010` before the Worker runs. This is
different from an application JSON 401/403, which indicates an authentication,
grant, or browser-origin failure.

Keep zone-wide Browser Integrity Check enabled and retain the zone custom WAF
rule with ref `agentkey_machine_api_skip_bic`. It skips only the `bic` product
for this expression:

```text
http.host eq "agentkey.dev" and http.request.method in {"GET" "POST" "OPTIONS"} and (http.request.uri.path in {"/api/me" "/api/tools"} or starts_with(http.request.uri.path, "/api/tools/"))
```

The rule uses `action: "skip"`, `action_parameters: { "products": ["bic"] }`,
and `logging: { "enabled": true }`. Do not add a phase or ruleset skip: managed
WAF, rate limits, and other custom rules must continue to run. Agent bearer-key,
organization, grant, and credential-origin checks remain enforced by the Worker.
The rule excludes browser authentication and admin routes. It is a zone setting,
so deploying or rolling back a Worker does not change it.

Run `npm run smoke:production --workspace app` after security-rule changes. It
checks Python, requests, curl, undici, and omitted User-Agent headers. Supplying
`AGENTKEY_API_KEY` in the environment also verifies authenticated catalog access
for those clients without printing credentials.

## D1 Mutation Semantics

Drizzle's D1 transaction path emits `BEGIN`, which the deployed Worker runtime
rejects. Production service mutations therefore run directly against the D1
executor today. Multi-write admin flows are not fully atomic until they are
rewritten around raw D1 `batch()`/SQL. Write authorization audit records before
enabling grants, and use conditional updates to avoid overwriting concurrent
decisions. A failed grant write can leave an audit record without enabling access.

## Rollback By Worker Version

Rollback is version-only: use the Cloudflare Workers dashboard or API to promote
the previous known-good `agentkey` Worker version. Do not route traffic back to
Vercel, Neon, Clerk, or Upstash.
