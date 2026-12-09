import assert from "node:assert/strict";
import test from "node:test";
import { type SQL } from "drizzle-orm";
import { SQLiteSyncDialect } from "drizzle-orm/sqlite-core";

import { POST as postAdminLoginCredential } from "@/app/api/admin/tools/[toolId]/login-credential/route";
import { generateStewardApiKey } from "@/lib/agent-keys";
import { encryptSecret } from "@/lib/crypto";
import { auditLog } from "@/lib/db/schema";
import { AppError } from "@/lib/http";
import { getLoginCredentialFieldForAdmin, listTools } from "@/lib/services/admin";
import {
  extractLoginCredentialFields,
  serializeLoginCredential,
} from "@/lib/totp";

process.env.ENCRYPTION_KEY = Buffer.alloc(32, 9).toString("base64");

// Public RFC 6238 ASCII test vector only ("12345678901234567890").
const RFC_6238_BASE32_SECRET = "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ";
const TOOL_UUID = "11111111-2222-4333-8444-555555555555";
const AGENT_UUID = "22222222-3333-4444-8555-666666666666";

async function withDb<T>(db: unknown, run: () => Promise<T>): Promise<T> {
  const previous = globalThis.__toolProvisioningDb;
  globalThis.__toolProvisioningDb = db as never;
  try {
    return await run();
  } finally {
    globalThis.__toolProvisioningDb = previous;
  }
}

test("extractLoginCredentialFields handles structured username, email alias, raw passwords, and brace-prefixed passwords", () => {
  assert.deepEqual(
    extractLoginCredentialFields(
      serializeLoginCredential({
        username: "admin@example.invalid",
        password: "synthetic-password-1",
      }),
    ),
    {
      username: "admin@example.invalid",
      password: "synthetic-password-1",
    },
  );

  assert.deepEqual(
    extractLoginCredentialFields(
      JSON.stringify({
        email: "ops@example.invalid",
        password: "synthetic-password-2",
      }),
    ),
    {
      username: "ops@example.invalid",
      password: "synthetic-password-2",
    },
  );

  assert.deepEqual(
    extractLoginCredentialFields("{not-json-brace-password!"),
    {
      username: "",
      password: "{not-json-brace-password!",
    },
  );

  assert.deepEqual(
    extractLoginCredentialFields(JSON.stringify({ username: "only-user@example.invalid" })),
    {
      username: "only-user@example.invalid",
      password: "",
    },
  );
});

test("getLoginCredentialFieldForAdmin returns only the requested field, audits before release, and fails closed on audit or policy errors", async () => {
  const dialect = new SQLiteSyncDialect();
  const syntheticPassword = "synthetic-vault-password-only";
  const encryptedLogin = encryptSecret(
    serializeLoginCredential({
      username: "billing@example.invalid",
      password: syntheticPassword,
    }),
  );
  const encryptedTotp = encryptSecret(RFC_6238_BASE32_SECRET);

  function buildDb(options?: {
    authType?: "login" | "api_key";
    mode?: "shared" | "per_agent";
    grantStatus?: "approved" | "pending" | "revoked" | null;
    failAudit?: boolean;
  }) {
    const audits: Array<Record<string, unknown>> = [];
    const mode = options?.mode ?? "shared";
    return {
      audits,
      query: {
        tools: {
          findFirst: async ({ where }: { where: SQL }) => {
            const sql = dialect.sqlToQuery(where);
            assert.match(sql.sql, /"tools"\."organization_id" = \?/);
            assert.deepEqual(sql.params, [TOOL_UUID, "org-1"]);
            return {
              id: TOOL_UUID,
              organizationId: "org-1",
              configKey: "acme-portal",
              name: "Acme Portal",
              authType: options?.authType ?? "login",
              credentialMode: mode,
              credentialEncrypted: mode === "shared" ? encryptedLogin : null,
              totpSecretEncrypted: mode === "shared" ? encryptedTotp : null,
            };
          },
        },
        accessGrants: {
          findFirst: async ({ where }: { where: SQL }) => {
            const sql = dialect.sqlToQuery(where);
            assert.deepEqual(sql.params, ["org-1", AGENT_UUID, TOOL_UUID]);
            if (options?.grantStatus === null) {
              return undefined;
            }
            return {
              id: "grant-1",
              status: options?.grantStatus ?? "approved",
              credentialEncrypted: encryptedLogin,
              totpSecretEncrypted: encryptedTotp,
            };
          },
        },
        agents: {
          findFirst: async ({ where }: { where: SQL }) => {
            const sql = dialect.sqlToQuery(where);
            assert.deepEqual(sql.params, [AGENT_UUID, "org-1"]);
            return {
              id: AGENT_UUID,
              organizationId: "org-1",
              name: "Browser Agent",
            };
          },
        },
      },
      insert(table: unknown) {
        assert.equal(table, auditLog);
        return {
          values: async (entry: Record<string, unknown>) => {
            if (options?.failAudit) {
              throw new Error("audit write failed");
            }
            audits.push(entry);
          },
        };
      },
    };
  }

  const actor = {
    actorId: "user-1",
    actorEmail: "admin@example.invalid",
    actorType: "human" as const,
  };

  // 1. Copy username returns only username, never password or TOTP seed
  const usernameDb = buildDb();
  const usernameRes = await withDb(usernameDb, () =>
    getLoginCredentialFieldForAdmin(
      "org-1",
      TOOL_UUID,
      { field: "username", mode: "copy" },
      actor,
      { ip: "203.0.113.42", userAgent: "Mozilla/5.0" },
    ),
  );
  assert.deepEqual(usernameRes, {
    toolId: TOOL_UUID,
    field: "username",
    value: "billing@example.invalid",
  });
  assert.equal(JSON.stringify(usernameRes).includes(syntheticPassword), false);
  assert.equal(usernameDb.audits.length, 1);
  assert.equal(usernameDb.audits[0]?.action, "credential.admin_accessed");
  assert.deepEqual(usernameDb.audits[0]?.metadata, {
    toolId: TOOL_UUID,
    toolName: "Acme Portal",
    field: "username",
    mode: "copy",
    credentialMode: "shared",
    ip: "203.0.113.42",
    userAgent: "Mozilla/5.0",
  });

  // 2. Copy password returns password and never leaks plaintext into audit metadata
  const passwordDb = buildDb();
  const passwordRes = await withDb(passwordDb, () =>
    getLoginCredentialFieldForAdmin(
      "org-1",
      TOOL_UUID,
      { field: "password", mode: "reveal" },
      actor,
    ),
  );
  assert.equal(passwordRes.value, syntheticPassword);
  assert.equal(
    JSON.stringify(passwordDb.audits).includes(syntheticPassword),
    false,
  );
  assert.equal(
    (passwordDb.audits[0]?.metadata as Record<string, unknown>)?.mode,
    "reveal",
  );

  // 3. Copy OTP computes a 6-digit code in memory and never exposes the Base32 seed
  const otpDb = buildDb();
  const otpRes = await withDb(otpDb, () =>
    getLoginCredentialFieldForAdmin(
      "org-1",
      TOOL_UUID,
      { field: "otp", mode: "copy" },
      actor,
    ),
  );
  assert.match(otpRes.value, /^\d{6}$/);
  assert.equal(typeof otpRes.expiresInSeconds, "number");
  assert.equal(
    JSON.stringify(otpRes).includes(RFC_6238_BASE32_SECRET),
    false,
  );

  // 4. Per-agent login tools work for approved grants and fail for unapproved or missing agentId
  const perAgentDb = buildDb({ mode: "per_agent", grantStatus: "approved" });
  const perAgentRes = await withDb(perAgentDb, () =>
    getLoginCredentialFieldForAdmin(
      "org-1",
      TOOL_UUID,
      { field: "password", agentId: AGENT_UUID },
      actor,
    ),
  );
  assert.equal(perAgentRes.value, syntheticPassword);
  assert.equal(
    (perAgentDb.audits[0]?.metadata as Record<string, unknown>)?.agentName,
    "Browser Agent",
  );

  await withDb(buildDb({ mode: "per_agent" }), () =>
    assert.rejects(
      () =>
        getLoginCredentialFieldForAdmin(
          "org-1",
          TOOL_UUID,
          { field: "password" },
          actor,
        ),
      (err) => err instanceof AppError && err.status === 400,
    ),
  );

  await withDb(buildDb({ mode: "per_agent", grantStatus: "revoked" }), () =>
    assert.rejects(
      () =>
        getLoginCredentialFieldForAdmin(
          "org-1",
          TOOL_UUID,
          { field: "password", agentId: AGENT_UUID },
          actor,
        ),
      (err) => err instanceof AppError && err.status === 404,
    ),
  );

  // 5. Non-login tools (e.g. api_key) are rejected with 400
  await withDb(buildDb({ authType: "api_key" }), () =>
    assert.rejects(
      () =>
        getLoginCredentialFieldForAdmin(
          "org-1",
          TOOL_UUID,
          { field: "password" },
          actor,
        ),
      (err) => err instanceof AppError && err.status === 400,
    ),
  );

  // 6. Steward actorType is rejected at the service layer even if called directly
  await withDb(buildDb(), () =>
    assert.rejects(
      () =>
        getLoginCredentialFieldForAdmin(
          "org-1",
          TOOL_UUID,
          { field: "password" },
          {
            actorId: "steward-1",
            actorEmail: "Steward",
            actorType: "steward" as unknown as "human",
          },
        ),
      (err) => err instanceof AppError && err.status === 403,
    ),
  );

  // 7. Audit write failure fails closed before releasing the secret
  await withDb(buildDb({ failAudit: true }), () =>
    assert.rejects(
      () =>
        getLoginCredentialFieldForAdmin(
          "org-1",
          TOOL_UUID,
          { field: "password" },
          actor,
        ),
      /audit write failed/,
    ),
  );
});

test("POST /api/admin/tools/[toolId]/login-credential blocks bearer tokens and cross-origin requests, and listTools never leaks secrets", async () => {
  const previousAppUrl = process.env.APP_URL;
  process.env.APP_URL = "https://agentkey.dev";

  try {
    const stewardKey = generateStewardApiKey();
    const bearerRes = await postAdminLoginCredential(
      new Request(
        `https://agentkey.dev/api/admin/tools/${TOOL_UUID}/login-credential`,
        {
          method: "POST",
          headers: {
            authorization: `Bearer ${stewardKey}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({ field: "password" }),
        },
      ),
      { params: Promise.resolve({ toolId: TOOL_UUID }) },
    );
    assert.equal(bearerRes.status, 403);

    for (const badHeaders of [
      {},
      { origin: "https://evil.example" },
      { origin: "https://evil.example", "sec-fetch-site": "same-origin" },
      { origin: "null" },
    ] as Array<Record<string, string>>) {
      const csrfRes = await postAdminLoginCredential(
        new Request(
          `https://agentkey.dev/api/admin/tools/${TOOL_UUID}/login-credential`,
          {
            method: "POST",
            headers: {
              "content-type": "application/json",
              ...badHeaders,
            },
            body: JSON.stringify({ field: "password" }),
          },
        ),
        { params: Promise.resolve({ toolId: TOOL_UUID }) },
      );
      assert.equal(csrfRes.status, 403);
    }

    // Verify listTools exposes boolean credentialConfigured without leaking ciphertext or plaintext
    const secretPlaintext = "synthetic-never-in-catalog-dto";
    const encrypted = encryptSecret(
      serializeLoginCredential({
        username: "admin@example.invalid",
        password: secretPlaintext,
      }),
    );
    const toolsList = await withDb(
      {
        query: {
          tools: {
            findMany: async () => [
              {
                id: TOOL_UUID,
                organizationId: "org-1",
                configKey: "portal",
                name: "Portal",
                description: "Login portal",
                url: "https://portal.example.invalid",
                authType: "login" as const,
                rotationPolicy: "periodic" as const,
                authMetadata: null,
                credentialMode: "shared" as const,
                credentialEncrypted: encrypted,
                totpSecretEncrypted: null,
                credentialLastRotatedAt: new Date("2026-04-01T00:00:00Z"),
                credentialExpiresAt: null,
                instructions: "Sign in",
                currentInstructionVersionId: "v1",
                createdAt: new Date("2026-04-01T00:00:00Z"),
                updatedAt: new Date("2026-04-01T00:00:00Z"),
              },
            ],
          },
        },
        select() {
          return {
            from() {
              return this;
            },
            innerJoin() {
              return this;
            },
            where() {
              return this;
            },
            orderBy: async () => [],
          };
        },
      },
      () => listTools("org-1"),
    );

    assert.equal(toolsList.length, 1);
    assert.equal(toolsList[0]?.credentialConfigured, true);
    assert.equal("credentialEncrypted" in (toolsList[0] ?? {}), false);
    assert.equal(JSON.stringify(toolsList).includes(secretPlaintext), false);
    assert.equal(JSON.stringify(toolsList).includes(encrypted), false);
  } finally {
    if (previousAppUrl === undefined) {
      Reflect.deleteProperty(process.env, "APP_URL");
    } else {
      process.env.APP_URL = previousAppUrl;
    }
  }
});
