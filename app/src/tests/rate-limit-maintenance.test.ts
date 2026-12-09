import assert from "node:assert/strict";
import test from "node:test";

import { GET as getToolsRoute } from "@/app/api/tools/route";
import { POST as postToolRequestRoute } from "@/app/api/tools/[toolId]/request/route";
import { generateAgentApiKey, hashAgentApiKey } from "@/lib/agent-keys";
import { runScheduledMaintenance } from "@/lib/maintenance";
import {
  buildAgentRateLimitAudit,
  enforceRateLimit,
  getAgentRateLimitSubject,
  getRateLimitDecision,
  RateLimitError,
} from "@/lib/ratelimit";

async function withMockRateLimitD1(
  d1: unknown,
  callback: () => Promise<unknown>,
) {
  const previousD1 = globalThis.__toolProvisioningRateLimitD1;
  globalThis.__toolProvisioningRateLimitD1 = d1 as never;

  try {
    return await callback();
  } finally {
    globalThis.__toolProvisioningRateLimitD1 = previousD1;
  }
}

async function withFixedNow<T>(now: number, callback: () => Promise<T>) {
  const previousNow = Date.now;
  Date.now = () => now;

  try {
    return await callback();
  } finally {
    Date.now = previousNow;
  }
}

test("rate-limit decisions expose tier headers and reset expired windows", () => {
  const fresh = getRateLimitDecision(null, "request", 1_000);

  assert.deepEqual(fresh.headers, {
    "X-RateLimit-Limit": "10",
    "X-RateLimit-Remaining": "9",
    "X-RateLimit-Reset": "3601000",
    "X-RateLimit-Policy": "10;w=3600",
  });

  const reset = getRateLimitDecision(
    {
      count: 120,
      windowStart: 1_000,
      windowMs: 60_000,
    },
    "read",
    61_000,
  );

  assert.equal(reset.count, 1);
  assert.equal(reset.headers["X-RateLimit-Remaining"], "119");

  const magicLinkEmail = getRateLimitDecision(
    {
      count: 5,
      windowStart: 10_000,
      windowMs: 900_000,
    },
    "magicLinkEmail",
    11_000,
  );

  assert.equal(magicLinkEmail.exceeded, true);
  assert.deepEqual(magicLinkEmail.headers, {
    "Retry-After": "899",
    "X-RateLimit-Limit": "5",
    "X-RateLimit-Remaining": "0",
    "X-RateLimit-Reset": "910000",
    "X-RateLimit-Policy": "5;w=900",
  });
});

test("rate limiting updates buckets with one atomic D1 upsert", async () => {
  let preparedSql = "";
  let bucket: {
    key: string;
    count: number;
    windowStart: number;
    windowMs: number;
    updatedAt: number;
  } | null = null;
  const d1 = {
    prepare(sql: string) {
      preparedSql = sql;

      return {
        bind(key: string, now: number, windowMs: number, updatedAt: number) {
          return {
            first: async () => {
              const shouldReset =
                !bucket ||
                now - bucket.windowStart >= windowMs ||
                bucket.windowMs !== windowMs;
              bucket = {
                key,
                count: shouldReset ? 1 : (bucket?.count ?? 0) + 1,
                windowStart: shouldReset ? now : (bucket?.windowStart ?? now),
                windowMs,
                updatedAt,
              };

              return {
                count: bucket.count,
                windowStart: bucket.windowStart,
                windowMs: bucket.windowMs,
              };
            },
          };
        },
      };
    },
  };

  await withMockRateLimitD1(d1, async () => {
    await withFixedNow(5_000, async () => {
      const first = await enforceRateLimit("agent-1", "request");
      const second = await enforceRateLimit("agent-1", "request");

      assert.equal(first["X-RateLimit-Remaining"], "9");
      assert.equal(second["X-RateLimit-Remaining"], "8");
      assert.equal(bucket?.count, 2);
      assert.match(preparedSql, /on conflict\(key\) do update/);
    });
  });
});

test("rate limiting throws with headers when a bucket exceeds its tier", async () => {
  let bucket = {
    key: "request:agent-1",
    count: 10,
    windowStart: 5_000,
    windowMs: 3_600_000,
    updatedAt: 5_000,
  };
  const d1 = {
    prepare() {
      return {
        bind(key: string, now: number, windowMs: number, updatedAt: number) {
          return {
            first: async () => {
              const shouldReset =
                now - bucket.windowStart >= windowMs ||
                bucket.windowMs !== windowMs;
              bucket = {
                key,
                count: shouldReset ? 1 : bucket.count + 1,
                windowStart: shouldReset ? now : bucket.windowStart,
                windowMs,
                updatedAt,
              };

              return {
                count: bucket.count,
                windowStart: bucket.windowStart,
                windowMs: bucket.windowMs,
              };
            },
          };
        },
      };
    },
  };

  await withMockRateLimitD1(d1, async () => {
    await withFixedNow(6_000, async () => {
      await assert.rejects(
        () => enforceRateLimit("agent-1", "request"),
        (error) =>
          error instanceof RateLimitError &&
          error.status === 429 &&
          error.headers["X-RateLimit-Remaining"] === "0" &&
          error.headers["Retry-After"] === "3599",
      );
    });
  });

  assert.equal(bucket.count, 11);
});

test("sub-key subjects isolate buckets and throttle rate_limit.exceeded audit rows to once per window", async () => {
  const buckets = new Map<
    string,
    { count: number; windowStart: number; windowMs: number }
  >();
  const d1 = {
    prepare() {
      return {
        bind(key: string, now: number, windowMs: number) {
          return {
            first: async () => {
              const existing = buckets.get(key);
              const shouldReset =
                !existing ||
                now - existing.windowStart >= windowMs ||
                existing.windowMs !== windowMs;
              const next = {
                count: shouldReset ? 1 : existing.count + 1,
                windowStart: shouldReset ? now : existing.windowStart,
                windowMs,
              };
              buckets.set(key, next);
              return next;
            },
          };
        },
      };
    },
  };

  const auditRows: Array<Record<string, unknown>> = [];
  let failAuditInsert = false;
  const previousDb = globalThis.__toolProvisioningDb;
  globalThis.__toolProvisioningDb = {
    insert() {
      return {
        async values(row: Record<string, unknown>) {
          if (failAuditInsert) {
            throw new Error("simulated D1 audit failure");
          }
          auditRows.push(row);
        },
      };
    },
  } as never;

  try {
    const subA = {
      organizationId: "org-1",
      agentId: "agent-1",
      agentName: "CI Runner",
      agentKeyId: "subkey-a",
      keyLabel: "worker-a",
    };
    const subB = {
      organizationId: "org-1",
      agentId: "agent-1",
      agentName: "CI Runner",
      agentKeyId: "subkey-b",
      keyLabel: "worker-b",
    };
    const rootAgent = {
      organizationId: "org-1",
      agentId: "agent-1",
      agentName: "CI Runner",
      agentKeyId: null,
      keyLabel: null,
    };

    assert.equal(getAgentRateLimitSubject(subA), "agent-1:key:subkey-a");
    assert.equal(getAgentRateLimitSubject(subB), "agent-1:key:subkey-b");
    assert.equal(getAgentRateLimitSubject(rootAgent), "agent-1");

    // Pre-fill sub-key A to the 60/min credential limit at t = 10_000
    buckets.set("credential:agent-1:key:subkey-a", {
      count: 60,
      windowStart: 10_000,
      windowMs: 60_000,
    });

    await withMockRateLimitD1(d1, async () => {
      await withFixedNow(25_000, async () => {
        const auditContextA = buildAgentRateLimitAudit(
          subA,
          {
            ip: "198.51.100.10",
            userAgent: "runner/1.0",
            caller: "key=worker-a",
          },
          "issue-tracker",
        );

        // Request #61 on sub-key A throws 429 with Retry-After=45 and writes 1 audit row
        await assert.rejects(
          () =>
            enforceRateLimit(
              getAgentRateLimitSubject(subA),
              "credential",
              auditContextA,
            ),
          (error) =>
            error instanceof RateLimitError &&
            error.status === 429 &&
            error.headers["Retry-After"] === "45",
        );
        assert.equal(auditRows.length, 1);
        assert.equal(auditRows[0]?.action, "rate_limit.exceeded");
        assert.equal(auditRows[0]?.targetType, "tool");
        assert.equal(auditRows[0]?.targetId, "issue-tracker");
        assert.deepEqual(auditRows[0]?.metadata, {
          tier: "credential",
          limit: 60,
          windowMs: 60_000,
          retryAfterSeconds: 45,
          agentKeyId: "subkey-a",
          keyLabel: "worker-a",
          toolIdentifier: "issue-tracker",
          ip: "198.51.100.10",
          userAgent: "runner/1.0",
          caller: "key=worker-a",
        });

        // Requests #62 and #63 in the same window still throw 429, without writing duplicate audit rows
        await assert.rejects(
          () =>
            enforceRateLimit(
              getAgentRateLimitSubject(subA),
              "credential",
              auditContextA,
            ),
          (error) => error instanceof RateLimitError && error.status === 429,
        );
        assert.equal(auditRows.length, 1);

        // Sibling sub-key B and root key under the same agent remain completely unaffected
        const bHeaders = await enforceRateLimit(
          getAgentRateLimitSubject(subB),
          "credential",
          buildAgentRateLimitAudit(
            subB,
            { ip: "198.51.100.11", userAgent: "runner/1.0", caller: "key=worker-b" },
            "issue-tracker",
          ),
        );
        assert.equal(bHeaders["X-RateLimit-Remaining"], "59");
        assert.equal("Retry-After" in bHeaders, false);

        const rootHeaders = await enforceRateLimit(
          getAgentRateLimitSubject(rootAgent),
          "credential",
        );
        assert.equal(rootHeaders["X-RateLimit-Remaining"], "59");
      });

      // If audit logging throws on a fresh window overflow, 429 enforcement still succeeds
      buckets.set("credential:agent-1:key:subkey-b", {
        count: 60,
        windowStart: 80_000,
        windowMs: 60_000,
      });
      failAuditInsert = true;
      await withFixedNow(90_000, async () => {
        await assert.rejects(
          () =>
            enforceRateLimit(
              getAgentRateLimitSubject(subB),
              "credential",
              buildAgentRateLimitAudit(
                subB,
                { ip: "198.51.100.11", userAgent: "runner/1.0" },
                "issue-tracker",
              ),
            ),
          (error) =>
            error instanceof RateLimitError &&
            error.status === 429 &&
            error.headers["Retry-After"] === "50",
        );
      });
    });
  } finally {
    globalThis.__toolProvisioningDb = previousDb;
  }
});

test("scheduled maintenance purges expired auth and stale rate-limit rows", async () => {
  const statements: Array<{ sql: string; value: number }> = [];
  const db = {
    prepare(sql: string) {
      return {
        bind(value: number) {
          statements.push({ sql, value });

          return { sql, value };
        },
      };
    },
    batch: async () =>
      [
        { success: true, meta: { changes: 2 } },
        { success: true, meta: { changes: 3 } },
        { success: true, meta: { changes: 4 } },
      ] as D1Result[],
  };

  const result = await runScheduledMaintenance(db as never, 1_000_000);

  assert.deepEqual(result, {
    authLoginTokensDeleted: 2,
    authSessionsDeleted: 3,
    rateLimitBucketsDeleted: 4,
  });
  assert.deepEqual(statements, [
    {
      sql: "delete from auth_login_tokens where expires_at <= ?",
      value: 1_000_000,
    },
    {
      sql: "delete from auth_sessions where expires_at <= ? or revoked_at is not null",
      value: 1_000_000,
    },
    {
      sql: "delete from rate_limit_buckets where updated_at <= ?",
      value: 1_000_000 - 24 * 60 * 60 * 1000,
    },
  ]);
});

test("agent routes isolate read limits per sub-key while sharing inbox request limits per agent", async () => {
  const keyA = generateAgentApiKey();
  const keyB = generateAgentApiKey();
  const hashA = hashAgentApiKey(keyA);
  const hashB = hashAgentApiKey(keyB);
  const agentRow = {
    id: "00000000-0000-4000-8000-000000000050",
    organizationId: "00000000-0000-4000-8000-000000000010",
    name: "Automation Worker",
    description: "Synthetic agent",
    status: "active",
    createdAt: new Date("2026-01-01T00:00:00Z"),
  };

  let activeKeyHash = "";
  let nextAgentLookupIsRoot = true;
  const auditRows: Array<Record<string, unknown>> = [];

  const buckets = new Map<
    string,
    { count: number; windowStart: number; windowMs: number }
  >([
    [
      `read:${agentRow.id}:key:subkey-a`,
      { count: 120, windowStart: 10_000, windowMs: 60_000 },
    ],
    [
      `request:${agentRow.id}`,
      { count: 10, windowStart: 10_000, windowMs: 3_600_000 },
    ],
  ]);

  const d1 = {
    prepare() {
      return {
        bind(key: string, now: number, windowMs: number) {
          return {
            first: async () => {
              const existing = buckets.get(key);
              const shouldReset =
                !existing ||
                now - existing.windowStart >= windowMs ||
                existing.windowMs !== windowMs;
              const next = {
                count: shouldReset ? 1 : existing.count + 1,
                windowStart: shouldReset ? now : existing.windowStart,
                windowMs,
              };
              buckets.set(key, next);
              return next;
            },
          };
        },
      };
    },
  };

  const previousDb = globalThis.__toolProvisioningDb;
  globalThis.__toolProvisioningDb = {
    query: {
      agents: {
        findFirst: async () => {
          if (nextAgentLookupIsRoot) {
            nextAgentLookupIsRoot = false;
            return null;
          }
          return agentRow;
        },
      },
      agentKeys: {
        findFirst: async () => {
          if (activeKeyHash === hashA) {
            return {
              id: "subkey-a",
              organizationId: agentRow.organizationId,
              agentId: agentRow.id,
              label: "worker-a",
              keyHash: hashA,
              status: "active",
              revokedAt: null,
            };
          }
          if (activeKeyHash === hashB) {
            return {
              id: "subkey-b",
              organizationId: agentRow.organizationId,
              agentId: agentRow.id,
              label: "worker-b",
              keyHash: hashB,
              status: "active",
              revokedAt: null,
            };
          }
          return null;
        },
      },
      tools: { findMany: async () => [] },
      accessGrants: { findMany: async () => [] },
    },
    update() {
      return {
        set() {
          return { where: async () => {} };
        },
      };
    },
    insert() {
      return {
        async values(row: Record<string, unknown>) {
          auditRows.push(row);
        },
      };
    },
  } as never;

  try {
    await withMockRateLimitD1(d1, async () => {
      await withFixedNow(20_000, async () => {
        // 1. Sub-key A hits 429 on GET /api/tools with Retry-After=50
        activeKeyHash = hashA;
        nextAgentLookupIsRoot = true;
        const resA = await getToolsRoute(
          new Request("https://agentkey.test/api/tools", {
            headers: { authorization: `Bearer ${keyA}` },
          }),
        );
        assert.equal(resA.status, 429);
        assert.equal(resA.headers.get("Retry-After"), "50");

        // 2. Sibling sub-key B succeeds on GET /api/tools with its own fresh bucket
        activeKeyHash = hashB;
        nextAgentLookupIsRoot = true;
        const resB = await getToolsRoute(
          new Request("https://agentkey.test/api/tools", {
            headers: { authorization: `Bearer ${keyB}` },
          }),
        );
        assert.equal(resB.status, 200);
        assert.equal(resB.headers.get("X-RateLimit-Remaining"), "119");
        assert.equal(resB.headers.get("Retry-After"), null);

        // 3. Sub-key B still shares the per-agent 10/hour request cap on POST /api/tools/{id}/request
        activeKeyHash = hashB;
        nextAgentLookupIsRoot = true;
        const reqResB = await postToolRequestRoute(
          new Request("https://agentkey.test/api/tools/issue-tracker/request", {
            method: "POST",
            headers: {
              authorization: `Bearer ${keyB}`,
              "content-type": "application/json",
            },
            body: JSON.stringify({ reason: "Need read access" }),
          }),
          { params: Promise.resolve({ toolId: "issue-tracker" }) },
        );
        assert.equal(reqResB.status, 429);
        assert.equal(reqResB.headers.get("Retry-After"), "3590");

        assert.equal(auditRows.length, 2);
        assert.equal(auditRows[0]?.action, "rate_limit.exceeded");
        assert.equal(
          (auditRows[0]?.metadata as Record<string, unknown>)?.keyLabel,
          "worker-a",
        );
        assert.equal(auditRows[1]?.action, "rate_limit.exceeded");
        assert.equal(
          (auditRows[1]?.metadata as Record<string, unknown>)?.tier,
          "request",
        );
      });
    });
  } finally {
    globalThis.__toolProvisioningDb = previousDb;
  }
});
