import assert from "node:assert/strict";
import test from "node:test";

import { POST as postStewardKey } from "@/app/api/admin/steward-keys/route";
import { PUT as putAdminTool } from "@/app/api/admin/tools/[toolId]/route";
import {
  generateAgentApiKey,
  generateStewardApiKey,
  hashAgentApiKey,
} from "@/lib/agent-keys";
import { getAdminContext } from "@/lib/auth/admin";
import { requireAgentRequestContext } from "@/lib/auth/agent";
import {
  auditLog,
  toolInstructionSuggestions,
  toolInstructionVersions,
  tools,
} from "@/lib/db/schema";
import { AppError, getRequestMetadata } from "@/lib/http";
import { getToolHealthStatus, updateTool } from "@/lib/services/admin";
import { notifyToolSuggestionCreated } from "@/lib/services/notifications";
import { formatVendedCredentialValue } from "@/lib/totp";

function createPassThroughRateLimitD1() {
  return {
    prepare() {
      return {
        bind(_key: string, now: number, windowMs: number) {
          return {
            first: async () => ({ count: 1, windowStart: now, windowMs }),
          };
        },
      };
    },
  };
}

test("steward bearer keys enforce granular scopes and reject browser Origin headers", async () => {
  const previousDb = globalThis.__toolProvisioningDb;
  const previousRl = globalThis.__toolProvisioningRateLimitD1;
  globalThis.__toolProvisioningRateLimitD1 = createPassThroughRateLimitD1() as never;

  const guideKey = generateStewardApiKey();
  const guideKeyHash = hashAgentApiKey(guideKey);
  const orgRow = {
    id: "00000000-0000-4000-8000-000000000010",
    name: "Synthetic Org",
    slug: "synthetic-org",
    legacyClerkOrgId: null,
    onboardingDismissedAt: null,
    createdAt: new Date("2026-01-01T00:00:00Z"),
    updatedAt: new Date("2026-01-01T00:00:00Z"),
  };

  let storedTool = {
    id: "00000000-0000-4000-8000-000000000020",
    organizationId: orgRow.id,
    configKey: "example-tool",
    name: "Example Tool",
    description: "Synthetic",
    url: null,
    authType: "api_key" as const,
    rotationPolicy: "periodic" as const,
    authMetadata: null,
    credentialMode: "shared" as const,
    instructions: "v1",
    currentInstructionVersionId: "00000000-0000-4000-8000-000000000030",
    credentialEncrypted: "encrypted_value",
    totpSecretEncrypted: null,
    credentialLastRotatedAt: null,
    credentialExpiresAt: null,
  };
  const auditRows: Array<Record<string, unknown>> = [];

  const db = {
    query: {
      tools: { findFirst: async () => storedTool },
      toolSuggestions: { findMany: async () => [] },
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
        limit: async () => [
          {
            key: {
              id: "00000000-0000-4000-8000-000000000099",
              organizationId: orgRow.id,
              name: "Guide Steward",
              keyPrefix: guideKey.slice(0, 16),
              keyHash: guideKeyHash,
              scopes: ["guides:write"],
              status: "active",
              revokedAt: null,
            },
            organization: orgRow,
          },
        ],
        orderBy: async () => [],
      };
    },
    insert(table: unknown) {
      return {
        values(values: Record<string, unknown>) {
          if (table === toolInstructionVersions) {
            return {
              returning: async () => [
                { ...values, id: "00000000-0000-4000-8000-000000000031" },
              ],
            };
          }
          assert.equal(table, auditLog);
          auditRows.push(values);
          return Promise.resolve();
        },
      };
    },
    update(table: unknown) {
      return {
        set(values: Record<string, unknown>) {
          return {
            where() {
              if (table === tools) {
                return {
                  returning: async () => {
                    storedTool = { ...storedTool, ...(values as Partial<typeof storedTool>) };
                    return [storedTool];
                  },
                };
              }
              return Promise.resolve();
            },
          };
        },
      };
    },
  };

  globalThis.__toolProvisioningDb = db as never;
  try {
    // Browser Origin header on a bearer admin request must be rejected
    await assert.rejects(
      () =>
        getAdminContext(
          new Request("https://agentkey.test/api/admin/tools", {
            headers: {
              authorization: `Bearer ${guideKey}`,
              origin: "https://evil.example",
            },
          }),
        ),
      (err) => err instanceof AppError && err.status === 403,
    );

    // Guide-only update succeeds with guides:write and logs actorType = "steward"
    const okRes = await putAdminTool(
      new Request(`https://agentkey.test/api/admin/tools/${storedTool.id}`, {
        method: "PUT",
        headers: {
          authorization: `Bearer ${guideKey}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ instructions: "v2 updated guide" }),
      }),
      { params: Promise.resolve({ toolId: storedTool.id }) },
    );
    assert.equal(okRes.status, 200);
    assert.equal(storedTool.instructions, "v2 updated guide");
    assert.equal(auditRows[0]?.actorType, "steward");
    assert.equal(auditRows[0]?.actorLabel, "Guide Steward");

    // Credential rotation with only guides:write must be rejected with 403
    const deniedRes = await putAdminTool(
      new Request(`https://agentkey.test/api/admin/tools/${storedTool.id}`, {
        method: "PUT",
        headers: {
          authorization: `Bearer ${guideKey}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ credential: "attempted-rotation" }),
      }),
      { params: Promise.resolve({ toolId: storedTool.id }) },
    );
    assert.equal(deniedRes.status, 403);

    // Steward keys cannot mint other steward keys (requires browser same-origin session)
    const mintAttempt = await postStewardKey(
      new Request("https://agentkey.test/api/admin/steward-keys", {
        method: "POST",
        headers: {
          authorization: `Bearer ${guideKey}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ name: "Escalated", scopes: ["*"] }),
      }),
    );
    assert.equal(mintAttempt.status, 403);
  } finally {
    globalThis.__toolProvisioningDb = previousDb;
    globalThis.__toolProvisioningRateLimitD1 = previousRl;
  }
});

test("named agent sub-keys authenticate under parent agent grants and attribute caller", async () => {
  const previousDb = globalThis.__toolProvisioningDb;
  const previousRl = globalThis.__toolProvisioningRateLimitD1;
  globalThis.__toolProvisioningRateLimitD1 = createPassThroughRateLimitD1() as never;

  const subApiKey = generateAgentApiKey();
  const subKeyHash = hashAgentApiKey(subApiKey);
  let subKeyStatus: "active" | "revoked" = "active";

  const db = {
    query: {
      agents: {
        findFirst: async ({ where }: { where: unknown }) => {
          void where;
          // First lookup is by apiKeyHash (returns null), second is by agentId
          if (firstLookup) {
            firstLookup = false;
            return null;
          }
          return {
            id: "00000000-0000-4000-8000-000000000050",
            organizationId: "00000000-0000-4000-8000-000000000010",
            name: "Coding Agent",
            description: "Shared agent",
            status: "active",
            createdAt: new Date("2026-01-01T00:00:00Z"),
          };
        },
      },
      agentKeys: {
        findFirst: async () => ({
          id: "00000000-0000-4000-8000-000000000051",
          organizationId: "00000000-0000-4000-8000-000000000010",
          agentId: "00000000-0000-4000-8000-000000000050",
          label: "codex-lanes",
          keyHash: subKeyHash,
          status: subKeyStatus,
          revokedAt: subKeyStatus === "revoked" ? new Date() : null,
        }),
      },
    },
    update() {
      return {
        set() {
          return { where: async () => {} };
        },
      };
    },
  };

  let firstLookup = true;
  globalThis.__toolProvisioningDb = db as never;
  try {
    const req = new Request("https://agentkey.test/api/tools", {
      headers: { authorization: `Bearer ${subApiKey}` },
    });
    const ctx = await requireAgentRequestContext(req);
    assert.equal(ctx.agentId, "00000000-0000-4000-8000-000000000050");
    assert.equal(ctx.keyLabel, "codex-lanes");

    const meta = getRequestMetadata(req, ctx.keyLabel);
    assert.equal(meta.caller, "key=codex-lanes");

    // Revoked sub-key must fail with 401
    firstLookup = true;
    subKeyStatus = "revoked";
    await assert.rejects(
      () => requireAgentRequestContext(req),
      (err) => err instanceof AppError && err.status === 401,
    );
  } finally {
    globalThis.__toolProvisioningDb = previousDb;
    globalThis.__toolProvisioningRateLimitD1 = previousRl;
  }
});

test("non_expiring rotation policy, new auth types, multi-suggestion accept, and stewardManaged work as expected", async () => {
  // 1. rotationPolicy: non_expiring stays healthy past 90 days
  const oldDate = new Date("2025-01-01T00:00:00Z");
  const now = new Date("2026-11-28T00:00:00Z");
  assert.equal(
    getToolHealthStatus(
      {
        credentialMode: "shared",
        credentialEncrypted: "enc",
        credentialLastRotatedAt: oldDate,
        credentialExpiresAt: null,
        rotationPolicy: "periodic",
      },
      now,
    ),
    "attention",
  );
  assert.equal(
    getToolHealthStatus(
      {
        credentialMode: "shared",
        credentialEncrypted: "enc",
        credentialLastRotatedAt: oldDate,
        credentialExpiresAt: null,
        rotationPolicy: "non_expiring",
      },
      now,
    ),
    "healthy",
  );

  // 2. formatVendedCredentialValue parses JSON objects for email_otp, json_bundle, and service_account
  assert.deepEqual(
    formatVendedCredentialValue(
      "email_otp",
      JSON.stringify({ email: "qa@example.invalid", auth_flow: "email_otp" }),
    ),
    { email: "qa@example.invalid", auth_flow: "email_otp" },
  );
  assert.deepEqual(
    formatVendedCredentialValue("json_bundle", '{"appKey":"k1","appSecret":"s1"}'),
    { appKey: "k1", appSecret: "s1" },
  );
  assert.equal(
    formatVendedCredentialValue("connection_uri", "postgresql://localhost:5432/db"),
    "postgresql://localhost:5432/db",
  );

  // 3. Multi-suggestion acceptance marks all listed suggestions accepted in one updateTool call
  const previousDb = globalThis.__toolProvisioningDb;
  const s1Id = "00000000-0000-4000-8000-000000000101";
  const s2Id = "00000000-0000-4000-8000-000000000102";
  const suggestionMap = new Map([
    [s1Id, { id: s1Id, organizationId: "org-1", toolId: "tool-1", status: "pending", acceptedVersionId: null as string | null }],
    [s2Id, { id: s2Id, organizationId: "org-1", toolId: "tool-1", status: "pending", acceptedVersionId: null as string | null }],
  ]);
  let lookupIdx = 0;
  const lookupOrder = [s1Id, s2Id];
  let stored = {
    id: "tool-1",
    organizationId: "org-1",
    configKey: "example",
    name: "Example",
    description: "Synthetic",
    url: null,
    authType: "json_bundle" as const,
    rotationPolicy: "non_expiring" as const,
    authMetadata: null,
    credentialMode: "shared" as const,
    instructions: "v1",
    currentInstructionVersionId: "v-1",
    credentialEncrypted: "enc",
    totpSecretEncrypted: null,
    credentialLastRotatedAt: oldDate,
    credentialExpiresAt: null,
  };
  let webhookAttempted = false;

  globalThis.__toolProvisioningDb = {
    query: {
      tools: { findFirst: async () => stored },
      toolInstructionSuggestions: {
        findFirst: async () => suggestionMap.get(lookupOrder[lookupIdx++]) ?? null,
      },
      toolSuggestions: { findMany: async () => [] },
      organizations: {
        findFirst: async () => ({ id: "org-1", name: "Synthetic Org" }),
      },
      organizationNotificationSettings: {
        findFirst: async () => ({
          organizationId: "org-1",
          stewardManaged: true,
          slackWebhookEncrypted: "should_not_even_decrypt",
          discordWebhookEncrypted: null,
        }),
      },
    },
    insert(table: unknown) {
      return {
        values(values: Record<string, unknown>) {
          if (table === toolInstructionVersions) {
            return { returning: async () => [{ ...values, id: "v-2" }] };
          }
          if (table === auditLog && values.action === "notification.failed") {
            webhookAttempted = true;
          }
          return Promise.resolve();
        },
      };
    },
    update(table: unknown) {
      return {
        set(values: Record<string, unknown>) {
          return {
            where() {
              if (table === toolInstructionSuggestions) {
                for (const s of suggestionMap.values()) {
                  if (s.status === "pending") {
                    s.status = "accepted";
                    s.acceptedVersionId = String(values.acceptedVersionId);
                    break;
                  }
                }
                return Promise.resolve();
              }
              return {
                returning: async () => {
                  stored = { ...stored, ...(values as Partial<typeof stored>) };
                  return [stored];
                },
              };
            },
          };
        },
      };
    },
    select() {
      return {
        from() { return this; },
        innerJoin() { return this; },
        where() { return this; },
        orderBy: async () => [],
      };
    },
  } as never;

  try {
    const updated = await updateTool(
      "org-1",
      "tool-1",
      {
        instructions: "Merged v2 guide",
        acceptedInstructionSuggestionIds: [s1Id, s2Id],
      },
      { actorId: "steward-1", actorEmail: "Steward", actorType: "steward" },
    );
    assert.equal(updated.healthStatus, "healthy");
    assert.equal(suggestionMap.get(s1Id)?.status, "accepted");
    assert.equal(suggestionMap.get(s2Id)?.status, "accepted");
    assert.equal(suggestionMap.get(s1Id)?.acceptedVersionId, "v-2");
    assert.equal(suggestionMap.get(s2Id)?.acceptedVersionId, "v-2");

    // 4. stewardManaged suppresses webhook dispatch completely
    await notifyToolSuggestionCreated({
      organizationId: "org-1",
      agentId: "agent-1",
      agentName: "Agent",
      suggestionId: "sug-1",
      toolName: "Example",
      reason: "Test",
      requestedAt: now,
      appOrigin: "https://agentkey.test",
    });
    assert.equal(webhookAttempted, false);
  } finally {
    globalThis.__toolProvisioningDb = previousDb;
  }
});
