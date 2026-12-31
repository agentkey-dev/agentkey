import assert from "node:assert/strict";
import test from "node:test";

import { POST as postStewardKey } from "@/app/api/admin/steward-keys/route";
import { GET as getStewardRadar } from "@/app/api/admin/steward/radar/route";
import { POST as postAdminTools } from "@/app/api/admin/tools/route";
import { PUT as putAdminTool } from "@/app/api/admin/tools/[toolId]/route";
import {
  generateAgentApiKey,
  generateStewardApiKey,
  hashAgentApiKey,
} from "@/lib/agent-keys";
import { getAdminContext } from "@/lib/auth/admin";
import { requireAgentRequestContext } from "@/lib/auth/agent";
import {
  accessGrants,
  auditLog,
  toolInstructionSuggestions,
  toolInstructionVersions,
  tools,
} from "@/lib/db/schema";
import { AppError, getRequestMetadata } from "@/lib/http";
import { createTool, getToolHealthStatus, updateTool } from "@/lib/services/admin";
import { notifyToolSuggestionCreated } from "@/lib/services/notifications";
import { detectVendAnomalies } from "@/lib/services/steward";
import { formatVendedCredentialValue } from "@/lib/totp";
import { createToolSchema } from "@/lib/validation";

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

test("detectVendAnomalies flags window and active 1h spikes against disjoint 7d baselines", () => {
  const tRecent = Date.parse("2026-06-15T11:55:00.000Z");
  const tEarlier = Date.parse("2026-06-15T06:10:00.000Z");

  const anomalies = detectVendAnomalies(
    [
      // 1. Finished 24h spike (1200 vs 20/day baseline = 60x, inactive in last 1h)
      {
        toolId: "tool-batch",
        toolName: "Analytics API",
        caller: "(unattributed)",
        action: "credential.vended",
        cnt: 1200,
        lastVendedAt: tEarlier,
        vendsLast1h: 0,
      },
      // 2. Active 1h burst still under the 250 window floor (75 vs 2/hour = 37.5x)
      {
        toolId: "tool-burst",
        toolName: "Deploy API",
        caller: "worker-sync",
        action: "credential.vended",
        cnt: 75,
        lastVendedAt: tRecent,
        vendsLast1h: 75,
      },
      // 3. Brand-new caller with zero prior baseline hitting both window and 1h floors
      {
        toolId: "tool-new",
        toolName: "Payments API",
        caller: "new-runner",
        action: "otp.vended",
        cnt: 600,
        lastVendedAt: String(tRecent),
        vendsLast1h: 180,
      },
      // 4. Steady legitimate high-volume caller (1500 vs 1500/day = 1x) -> ignored
      {
        toolId: "tool-steady",
        toolName: "Monitor DB",
        caller: "health-probe",
        action: "credential.vended",
        cnt: 1500,
        lastVendedAt: tRecent,
        vendsLast1h: 65,
      },
      // 5. Moderate increase below 5x (300 vs 100/day = 3x) -> ignored
      {
        toolId: "tool-mod",
        toolName: "Search API",
        caller: "indexer",
        action: "credential.vended",
        cnt: 300,
        lastVendedAt: tRecent,
        vendsLast1h: 10,
      },
      // 6. Below absolute floors even with zero prior baseline -> ignored
      {
        toolId: "tool-small",
        toolName: "Small API",
        caller: "fresh-script",
        action: "credential.vended",
        cnt: 200,
        lastVendedAt: tRecent,
        vendsLast1h: 40,
      },
      // 7. Refused and rate-limit events never trigger vend anomalies
      {
        toolId: "tool-refused",
        toolName: "Locked API",
        caller: "(unattributed)",
        action: "credential.refused",
        cnt: 900,
        lastVendedAt: tRecent,
        vendsLast1h: 120,
      },
      {
        toolId: "tool-throttled",
        toolName: "issue-tracker",
        caller: "key=worker-a",
        action: "rate_limit.exceeded",
        cnt: 900,
        lastVendedAt: tRecent,
        vendsLast1h: 120,
      },
      // 8. Mid-window rename: two rows for same toolId summing to 320 (>= 250)
      {
        toolId: "tool-renamed",
        toolName: "Legacy Name",
        caller: "cron-a",
        action: "credential.vended",
        cnt: 140,
        lastVendedAt: tEarlier,
        vendsLast1h: 0,
      },
      {
        toolId: "tool-renamed",
        toolName: "Current Name",
        caller: "cron-a",
        action: "credential.vended",
        cnt: 180,
        lastVendedAt: new Date("2026-06-15T09:00:00.000Z"),
        vendsLast1h: 5,
      },
    ],
    [
      { toolKey: "tool-batch", caller: "(unattributed)", action: "credential.vended", cnt: 140 },
      { toolKey: "tool-burst", caller: "worker-sync", action: "credential.vended", cnt: 336 },
      { toolKey: "tool-steady", caller: "health-probe", action: "credential.vended", cnt: 10500 },
      { toolKey: "tool-mod", caller: "indexer", action: "credential.vended", cnt: 700 },
      { toolKey: "tool-renamed", caller: "cron-a", action: "credential.vended", cnt: 70 },
    ],
    24,
  );

  assert.equal(anomalies.length, 4);

  // Active anomalies sort first, ordered by vendsLast1h desc
  assert.deepEqual(anomalies[0], {
    toolId: "tool-new",
    toolName: "Payments API",
    caller: "new-runner",
    action: "otp.vended",
    windowCount: 600,
    vendsLast1h: 180,
    lastVendedAt: "2026-06-15T11:55:00.000Z",
    baselineCount7d: 0,
    baselineDailyAvg: 0,
    baselineWindowExpected: 0,
    windowMultiplier: null,
    lastHourMultiplier: null,
    triggers: ["window_spike", "last_hour_spike"],
    active: true,
  });

  assert.deepEqual(anomalies[1], {
    toolId: "tool-burst",
    toolName: "Deploy API",
    caller: "worker-sync",
    action: "credential.vended",
    windowCount: 75,
    vendsLast1h: 75,
    lastVendedAt: "2026-06-15T11:55:00.000Z",
    baselineCount7d: 336,
    baselineDailyAvg: 48,
    baselineWindowExpected: 48,
    windowMultiplier: 1.56,
    lastHourMultiplier: 37.5,
    triggers: ["last_hour_spike"],
    active: true,
  });

  // Inactive anomalies follow, sorted by vendsLast1h desc then windowCount desc
  assert.deepEqual(anomalies[2], {
    toolId: "tool-renamed",
    toolName: "Current Name",
    caller: "cron-a",
    action: "credential.vended",
    windowCount: 320,
    vendsLast1h: 5,
    lastVendedAt: "2026-06-15T09:00:00.000Z",
    baselineCount7d: 70,
    baselineDailyAvg: 10,
    baselineWindowExpected: 10,
    windowMultiplier: 32,
    lastHourMultiplier: 12,
    triggers: ["window_spike"],
    active: false,
  });

  assert.deepEqual(anomalies[3], {
    toolId: "tool-batch",
    toolName: "Analytics API",
    caller: "(unattributed)",
    action: "credential.vended",
    windowCount: 1200,
    vendsLast1h: 0,
    lastVendedAt: "2026-06-15T06:10:00.000Z",
    baselineCount7d: 140,
    baselineDailyAvg: 20,
    baselineWindowExpected: 20,
    windowMultiplier: 60,
    lastHourMultiplier: 0,
    triggers: ["window_spike"],
    active: false,
  });

  // Boundary checks: exact 5.0x at floor triggers; 1 under floor or slightly under 5x does not
  assert.equal(
    detectVendAnomalies(
      [{ toolId: "t1", toolName: "T1", caller: "c", action: "credential.vended", cnt: 250, vendsLast1h: 0 }],
      [{ toolKey: "t1", caller: "c", action: "credential.vended", cnt: 350 }],
      24,
    ).length,
    1,
  );
  assert.equal(
    detectVendAnomalies(
      [{ toolId: "t1", toolName: "T1", caller: "c", action: "credential.vended", cnt: 249, vendsLast1h: 0 }],
      [{ toolKey: "t1", caller: "c", action: "credential.vended", cnt: 350 }],
      24,
    ).length,
    0,
  );
  assert.equal(
    detectVendAnomalies(
      [{ toolId: "t1", toolName: "T1", caller: "c", action: "credential.vended", cnt: 250, vendsLast1h: 0 }],
      [{ toolKey: "t1", caller: "c", action: "credential.vended", cnt: 351 }],
      24,
    ).length,
    0,
  );

  // Multi-day window scales expected baseline proportionally (168h = 7d)
  assert.equal(
    detectVendAnomalies(
      [{ toolId: "t2", toolName: "T2", caller: "c", action: "credential.vended", cnt: 350, vendsLast1h: 2 }],
      [{ toolKey: "t2", caller: "c", action: "credential.vended", cnt: 350 }],
      168,
    ).length,
    0,
  );
  assert.equal(
    detectVendAnomalies(
      [{ toolId: "t2", toolName: "T2", caller: "c", action: "credential.vended", cnt: 1750, vendsLast1h: 2 }],
      [{ toolKey: "t2", caller: "c", action: "credential.vended", cnt: 350 }],
      168,
    ).length,
    1,
  );
});

test("GET /api/admin/steward/radar exposes lastVendedAt, vendsLast1h, and vendAnomalies", async () => {
  const previousDb = globalThis.__toolProvisioningDb;
  const previousRl = globalThis.__toolProvisioningRateLimitD1;
  globalThis.__toolProvisioningRateLimitD1 = createPassThroughRateLimitD1() as never;

  const readKey = generateStewardApiKey();
  const readKeyHash = hashAgentApiKey(readKey);
  const orgRow = {
    id: "00000000-0000-4000-8000-000000000010",
    name: "Synthetic Org",
    slug: "synthetic-org",
    legacyClerkOrgId: null,
    onboardingDismissedAt: null,
    createdAt: new Date("2026-01-01T00:00:00Z"),
    updatedAt: new Date("2026-01-01T00:00:00Z"),
  };
  const spikeTs = Date.parse("2026-06-15T08:07:20.000Z");

  const db = {
    query: {
      auditLog: { findMany: async () => [] },
      tools: { findMany: async () => [] },
      accessGrants: { findMany: async () => [] },
      toolSuggestions: { findMany: async () => [] },
      toolInstructionSuggestions: { findMany: async () => [] },
      organizationNotificationSettings: { findFirst: async () => null },
    },
    select(fields: Record<string, unknown>) {
      return {
        from() {
          return this;
        },
        innerJoin() {
          return this;
        },
        leftJoin() {
          return this;
        },
        where() {
          return this;
        },
        groupBy() {
          if ("lastVendedAt" in fields) {
            return {
              orderBy: async () => [
                {
                  toolId: "00000000-0000-4000-8000-000000000201",
                  toolName: "Cloud DB",
                  caller: "(unattributed)",
                  action: "credential.vended",
                  cnt: 2800,
                  lastVendedAt: spikeTs,
                  vendsLast1h: 0,
                },
                {
                  toolId: "00000000-0000-4000-8000-000000000202",
                  toolName: "Issue Tracker",
                  caller: "cli-helper",
                  action: "credential.vended",
                  cnt: 12,
                  lastVendedAt: String(spikeTs),
                  vendsLast1h: 3,
                },
                {
                  toolId: "issue-tracker",
                  toolName: "issue-tracker",
                  caller: "key=worker-a",
                  action: "rate_limit.exceeded",
                  cnt: 2,
                  lastVendedAt: spikeTs,
                  vendsLast1h: 2,
                },
              ],
            };
          }
          if ("toolKey" in fields) {
            return Promise.resolve([
              {
                toolKey: "00000000-0000-4000-8000-000000000201",
                caller: "(unattributed)",
                action: "credential.vended",
                cnt: 210,
              },
              {
                toolKey: "00000000-0000-4000-8000-000000000202",
                caller: "cli-helper",
                action: "credential.vended",
                cnt: 84,
              },
            ]);
          }
          return Promise.resolve([]);
        },
        limit: async () =>
          "key" in fields
            ? [
                {
                  key: {
                    id: "00000000-0000-4000-8000-000000000098",
                    organizationId: orgRow.id,
                    name: "Radar Steward",
                    keyPrefix: readKey.slice(0, 16),
                    keyHash: readKeyHash,
                    scopes: ["steward:read"],
                    status: "active",
                    revokedAt: null,
                  },
                  organization: orgRow,
                },
              ]
            : [],
        orderBy: async () => [],
      };
    },
    update() {
      return {
        set() {
          return { where: async () => {} };
        },
      };
    },
  };

  globalThis.__toolProvisioningDb = db as never;
  try {
    const res = await getStewardRadar(
      new Request("https://agentkey.test/api/admin/steward/radar?hours=24", {
        headers: { authorization: `Bearer ${readKey}` },
      }),
    );
    assert.equal(res.status, 200);
    const body = (await res.json()) as {
      data: {
        vendAndRefusalSummary: Array<{
          tool_name: string | null;
          caller: string;
          action: string;
          cnt: number;
          lastVendedAt: string | null;
          vendsLast1h: number;
        }>;
        vendAnomalies: Array<{
          toolId: string | null;
          toolName: string | null;
          windowCount: number;
          vendsLast1h: number;
          lastVendedAt: string | null;
          baselineDailyAvg: number;
          windowMultiplier: number | null;
          triggers: string[];
          active: boolean;
        }>;
      };
    };

    assert.deepEqual(body.data.vendAndRefusalSummary, [
      {
        tool_name: "Cloud DB",
        caller: "(unattributed)",
        action: "credential.vended",
        cnt: 2800,
        lastVendedAt: "2026-06-15T08:07:20.000Z",
        vendsLast1h: 0,
      },
      {
        tool_name: "Issue Tracker",
        caller: "cli-helper",
        action: "credential.vended",
        cnt: 12,
        lastVendedAt: "2026-06-15T08:07:20.000Z",
        vendsLast1h: 3,
      },
      {
        tool_name: "issue-tracker",
        caller: "key=worker-a",
        action: "rate_limit.exceeded",
        cnt: 2,
        lastVendedAt: "2026-06-15T08:07:20.000Z",
        vendsLast1h: 2,
      },
    ]);

    assert.equal(body.data.vendAnomalies.length, 1);
    assert.equal(body.data.vendAnomalies[0]?.toolName, "Cloud DB");
    assert.equal(body.data.vendAnomalies[0]?.windowCount, 2800);
    assert.equal(body.data.vendAnomalies[0]?.vendsLast1h, 0);
    assert.equal(body.data.vendAnomalies[0]?.lastVendedAt, "2026-06-15T08:07:20.000Z");
    assert.equal(body.data.vendAnomalies[0]?.baselineDailyAvg, 30);
    assert.equal(body.data.vendAnomalies[0]?.windowMultiplier, 93.33);
    assert.deepEqual(body.data.vendAnomalies[0]?.triggers, ["window_spike"]);
    assert.equal(body.data.vendAnomalies[0]?.active, false);
  } finally {
    globalThis.__toolProvisioningDb = previousDb;
    globalThis.__toolProvisioningRateLimitD1 = previousRl;
  }
});

test("POST /api/admin/tools validates grantAgentIds, enforces grants:write for steward keys, and grants selected agents inline", async () => {
  const agentId = "00000000-0000-4000-8000-000000000401";
  const suspendedAgentId = "00000000-0000-4000-8000-000000000402";
  const orgId = "00000000-0000-4000-8000-000000000410";

  const perAgentParse = createToolSchema.safeParse({
    name: "Per-Agent Tool",
    authType: "api_key",
    credentialMode: "per_agent",
    grantAgentIds: [agentId],
  });
  assert.equal(perAgentParse.success, false);

  const sharedParse = createToolSchema.safeParse({
    name: "Shared Tool",
    authType: "api_key",
    credentialMode: "shared",
    credential: "example_synthetic_token",
    grantAgentIds: [agentId],
  });
  assert.equal(sharedParse.success, true);

  // Steward key with only tools:write must be rejected with 403 when grantAgentIds is non-empty.
  const previousDb = globalThis.__toolProvisioningDb;
  const previousRl = globalThis.__toolProvisioningRateLimitD1;
  globalThis.__toolProvisioningRateLimitD1 = createPassThroughRateLimitD1() as never;
  const toolsOnlyKey = generateStewardApiKey();
  const toolsOnlyHash = hashAgentApiKey(toolsOnlyKey);
  const orgRow = {
    id: orgId,
    name: "Synthetic Org",
    slug: "synthetic-org",
    legacyClerkOrgId: null,
    onboardingDismissedAt: null,
    createdAt: new Date("2026-01-01T00:00:00Z"),
    updatedAt: new Date("2026-01-01T00:00:00Z"),
  };

  globalThis.__toolProvisioningDb = {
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
              id: "00000000-0000-4000-8000-000000000499",
              organizationId: orgId,
              name: "Tools Only Steward",
              keyPrefix: toolsOnlyKey.slice(0, 16),
              keyHash: toolsOnlyHash,
              scopes: ["tools:write"],
              status: "active",
              revokedAt: null,
            },
            organization: orgRow,
          },
        ],
      };
    },
    update() {
      return {
        set() {
          return { where: async () => {} };
        },
      };
    },
  } as never;

  try {
    const res = await postAdminTools(
      new Request("https://agentkey.test/api/admin/tools", {
        method: "POST",
        headers: {
          authorization: `Bearer ${toolsOnlyKey}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          name: "Shared Tool",
          authType: "api_key",
          credentialMode: "shared",
          credential: "example_synthetic_token",
          grantAgentIds: [agentId],
        }),
      }),
    );
    assert.equal(res.status, 403);
    const body = (await res.json()) as { error: string };
    assert.match(body.error, /grants:write/);
  } finally {
    globalThis.__toolProvisioningDb = previousDb;
    globalThis.__toolProvisioningRateLimitD1 = previousRl;
  }

  // Service-level tests: pre-validation before insert + inline grant creation.
  const previousEncKey = process.env.ENCRYPTION_KEY_V2;
  process.env.ENCRYPTION_KEY_V2 = Buffer.alloc(32, 9).toString("base64");
  try {
    let toolInsertedOnBadAgent = false;
    const missingAgentDb = {
      query: {
        agents: {
          findMany: async () => [],
        },
      },
      insert() {
        toolInsertedOnBadAgent = true;
        throw new Error("should not insert tool when agent is missing");
      },
    };
    await assert.rejects(
      () =>
        createTool(
          orgId,
          {
            name: "Shared Tool",
            description: "",
            authType: "api_key",
            credentialMode: "shared",
            credential: "example_synthetic_token",
            grantAgentIds: [agentId],
          },
          { actorId: "admin-1", actorEmail: "admin@example.com", actorType: "human" },
          { db: missingAgentDb as never },
        ),
      (err: unknown) => err instanceof AppError && err.status === 404,
    );
    assert.equal(toolInsertedOnBadAgent, false);

    let toolInsertedOnSuspended = false;
    const suspendedAgentDb = {
      query: {
        agents: {
          findMany: async () => [
            { id: suspendedAgentId, organizationId: orgId, status: "suspended" },
          ],
        },
      },
      insert() {
        toolInsertedOnSuspended = true;
        throw new Error("should not insert tool when agent is suspended");
      },
    };
    await assert.rejects(
      () =>
        createTool(
          orgId,
          {
            name: "Shared Tool",
            description: "",
            authType: "api_key",
            credentialMode: "shared",
            credential: "example_synthetic_token",
            grantAgentIds: [suspendedAgentId],
          },
          { actorId: "admin-1", actorEmail: "admin@example.com", actorType: "human" },
          { db: suspendedAgentDb as never },
        ),
      (err: unknown) => err instanceof AppError && err.status === 409,
    );
    assert.equal(toolInsertedOnSuspended, false);

    let createdToolRow: Record<string, unknown> | null = null;
    const insertedGrants: Array<Record<string, unknown>> = [];
    const auditActions: string[] = [];
    const happyDb = {
      query: {
        agents: {
          findMany: async () => [
            { id: agentId, organizationId: orgId, name: "Worker Bot", status: "active" },
          ],
          findFirst: async () => ({
            id: agentId,
            organizationId: orgId,
            name: "Worker Bot",
            status: "active",
          }),
        },
        tools: {
          findMany: async () => [],
          findFirst: async () => createdToolRow,
        },
        toolSuggestions: {
          findMany: async () => [],
        },
        accessGrants: {
          findFirst: async () => null,
        },
      },
      select() {
        let targetTable: unknown = null;
        return {
          from(table: unknown) {
            targetTable = table;
            return this;
          },
          innerJoin() {
            return this;
          },
          where() {
            const rows =
              targetTable === tools
                ? []
                : insertedGrants.map((grant) => ({
                    id: grant.id,
                    agentId: grant.agentId,
                    agentName: "Worker Bot",
                    toolId: grant.toolId,
                    status: grant.status,
                  }));
            const result = Promise.resolve(rows) as Promise<typeof rows> & {
              orderBy: () => Promise<typeof rows>;
            };
            result.orderBy = async () => rows;
            return result;
          },
        };
      },
      insert(table: unknown) {
        return {
          values(values: Record<string, unknown>) {
            if (table === tools) {
              createdToolRow = {
                ...values,
                createdAt: new Date("2026-06-15T09:00:00Z"),
                updatedAt: new Date("2026-06-15T09:00:00Z"),
              };
              return { returning: async () => [createdToolRow] };
            }
            if (table === toolInstructionVersions) {
              return {
                returning: async () => [
                  { ...values, id: "00000000-0000-4000-8000-000000000450" },
                ],
              };
            }
            if (table === accessGrants) {
              insertedGrants.push(values);
              return { returning: async () => [values] };
            }
            if (table === auditLog) {
              auditActions.push(String(values.action));
              return Promise.resolve([]);
            }
            return { returning: async () => [values] };
          },
        };
      },
      update(table: unknown) {
        return {
          set(values: Record<string, unknown>) {
            return {
              where() {
                return {
                  returning: async () => {
                    if (table === tools && createdToolRow) {
                      createdToolRow = { ...createdToolRow, ...values };
                      return [createdToolRow];
                    }
                    return [];
                  },
                };
              },
            };
          },
        };
      },
    };

    const created = await createTool(
      orgId,
      {
        name: "Shared Tool",
        description: "Synthetic shared tool",
        authType: "api_key",
        credentialMode: "shared",
        credential: "example_synthetic_token",
        grantAgentIds: [agentId, agentId],
      },
      { actorId: "admin-1", actorEmail: "admin@example.com", actorType: "human" },
      { db: happyDb as never },
    );

    assert.equal(created.approvedAgents, 1);
    assert.equal(created.pendingAgents, 0);
    assert.deepEqual(created.approvedAgentList, [
      { agentId, agentName: "Worker Bot" },
    ]);
    assert.equal(insertedGrants.length, 1);
    assert.equal(insertedGrants[0]?.status, "approved");
    assert.ok(auditActions.includes("tool.created"));
    assert.ok(auditActions.includes("grant.assigned"));
  } finally {
    if (previousEncKey === undefined) delete process.env.ENCRYPTION_KEY_V2;
    else process.env.ENCRYPTION_KEY_V2 = previousEncKey;
  }
});
