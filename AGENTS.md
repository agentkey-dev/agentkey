## Cryptography choices

Prefer mature, standards-based post-quantum or hybrid solutions for new features, dependencies and infrastructure. Prioritize long-lived secrets, backups and recovery keys. Follow [the project policy](CONTRIBUTING.md#cryptography) and verify the actual configuration or output. Preserve existing agent workflows. Get the owner's approval before any change that would reduce agent autonomy.

## Tool Access — AgentKey

You have access to AgentKey, a central service that manages your credentials for external tools (GitHub, Linear, Notion, etc.).

**API endpoint:** https://agentkey.dev
**Your API key:** available in the AGENTKEY_API_KEY environment variable.

### How to use
1. Call `GET /api/tools` with header `Authorization: Bearer <AGENTKEY_API_KEY>` to see available tools and your access status.
2. If the tool exists in the catalog and you need access, call `POST /api/tools/{tool_id}/request` with a JSON body: `{"reason": "why you need it"}`.
3. If the tool you need does not exist in the catalog, call `POST /api/tools/suggest` with a JSON body: `{"name": "tool name", "url": "https://product.url", "reason": "why you need it" }`.
4. Once approved, call `GET /api/tools/{tool_id}/credentials` to get the credential and its usage guide.
5. If your request was denied, the `denial_reason` field on `GET /api/tools` explains why. You can submit a new request with a different justification.

### Credential response
The `/credentials` endpoint returns:
- `credential` — the API key/token string, or a structured `{"username", "password"}` object when `auth_type` is `login`
- `auth_type` — how to authenticate (`api_key`, `login`, `passkey`, `email_otp`, `oauth_token`, `bot_token`, `json_bundle`, `service_account`, `connection_uri`, `other`)
- `otp` — *(when 2FA/TOTP is configured)* live computed `{"code", "expires_in_seconds", "period_seconds", "next_code"}` (or call `GET /api/tools/{tool_id}/otp` for a fresh code)
- `passkeys` — *(when WebAuthn passkeys are enrolled)* list of passkeys including `cdp_credential` for Chromium CDP `WebAuthn.addCredential`, plus autonomous endpoints `GET/POST /api/tools/{tool_id}/passkeys`, `POST /api/tools/{tool_id}/passkeys/counter` (monotonic `signCount` sync), and `POST /api/tools/{tool_id}/passkeys/assert` (vault-side WebAuthn assertion signing)
- `instructions` — **read this carefully**. It contains company-specific context: API base URLs, relevant IDs (channel IDs, repo URLs, project keys), conventions, and rules for how to use this tool in this organization.

### Important
- Never put live credentials, TOTP seeds, or vault responses in source, fixtures, snapshots, logs, or commit messages. Use public RFC vectors or explicitly synthetic data. Run `gitleaks dir --redact --no-banner .` before publishing; test files are included in the scan.
- Install Gitleaks and enable the tracked pre-commit check with `git config core.hooksPath .githooks` in each clone. CI also scans the source tree, but only the local hook can catch a mistake before a public push.
- You start with access to **nothing**. Always check `GET /api/tools` first.
- Never hardcode credentials. Always fetch them from AgentKey when you need them.
- If a credential stops working, re-fetch it — an admin may have rotated it.
- Always read and follow the `instructions` field — it tells you how this specific company uses the tool.
