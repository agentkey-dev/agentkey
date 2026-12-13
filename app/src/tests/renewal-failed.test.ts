import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import type { SQL } from "drizzle-orm";
import { SQLiteSyncDialect } from "drizzle-orm/sqlite-core";

import { OPTIONS, POST } from "@/app/api/tools/[toolId]/renewal-failed/route";
import { generateAgentApiKey } from "@/lib/agent-keys";
import { auditLog } from "@/lib/db/schema";
import { AppError } from "@/lib/http";
import { reportRenewalFailureForAgent } from "@/lib/services/agent";

const toolId = "00000000-0000-4000-8000-000000000123";
const slug = "sample-mail";
const url = `https://example.test/api/tools/${slug}/renewal-failed`;
const context = { params: Promise.resolve({ toolId: slug }) };

function fixture(t: TestContext) {
  const previous = globalThis.__toolProvisioningDb;
  const previousLimits = globalThis.__toolProvisioningRateLimitD1;
  t.after(() => {
    globalThis.__toolProvisioningDb = previous;
    globalThis.__toolProvisioningRateLimitD1 = previousLimits;
  });
  const state = {
    mode: "shared",
    grant: "approved" as string | null,
    suspended: false,
    failAudit: false,
    reports: 1,
  };
  const events: Array<typeof auditLog.$inferInsert> = [];
  const dialect = new SQLiteSyncDialect();
  globalThis.__toolProvisioningDb = {
    query: {
      agents: {
        findFirst: async () => ({
          id: "agent", organizationId: "org", name: "Sample",
          status: state.suspended ? "suspended" : "active",
        }),
      },
      tools: {
        findFirst: async ({ where }: { where: SQL }) => {
          const query = dialect.sqlToQuery(where);
          assert.match(query.sql, /"tools"\."organization_id" = \?/);
          assert.equal(query.params[1], "org");
          if (query.params[0] === toolId || query.params[0] === slug) {
            return { id: toolId, credentialMode: state.mode, credentialEncrypted: "synthetic" };
          }
        },
      },
      accessGrants: {
        findFirst: async ({ where }: { where: SQL }) => {
          const query = dialect.sqlToQuery(where);
          assert.deepEqual(query.params, ["org", "agent", toolId]);
          assert.match(query.sql, /"organization_id".*"agent_id".*"tool_id"/);
          return state.grant ? { status: state.grant } : undefined;
        },
      },
    },
    insert(table: unknown) {
      assert.equal(table, auditLog);
      return { values: async (entry: typeof auditLog.$inferInsert) => {
        if (state.failAudit) throw new Error("audit unavailable");
        events.push(entry);
      } };
    },
  } as never;
  globalThis.__toolProvisioningRateLimitD1 = {
    prepare: () => ({
      bind: (key: string, windowStart: number, windowMs: number) => ({
        first: async () => ({
          count: key === "request:renewal-failed:agent" ? state.reports : 1,
          windowStart, windowMs,
        }),
      }),
    }),
  } as never;
  return { state, events };
}

test("renewal reports queue canonical IDs before delivery, and survive a provider failure", async t => {
  const { state, events } = fixture(t);
  const dispatched: Array<[string, string, number]> = [];
  const report = (identifier: string) => reportRenewalFailureForAgent(
    "org", "agent", identifier, "Sample", { ip: null, userAgent: null },
    async (org, id) => {
      dispatched.push([org, id, events.length]);
      throw new Error("private provider response");
    },
  );
  assert.equal(await report(slug), toolId);
  assert.equal(await report(toolId), toolId);
  assert.deepEqual(dispatched, [["org", toolId, 1], ["org", toolId, 2]]);
  for (const event of events) {
    assert.equal(event.action, "credential.renewal_failed");
    assert.equal(event.organizationId, "org");
    assert.equal(event.actorId, "agent");
    assert.equal(event.targetType, "tool");
    assert.equal(event.targetId, toolId);
    assert.deepEqual(event.metadata, { agentId: "agent", toolId, ip: null, userAgent: null });
  }
  state.failAudit = true;
  await assert.rejects(() => report(slug), /audit unavailable/);
  assert.equal(dispatched.length, 2);
});

test("renewal reports require an approved grant for a shared tool in the agent's organization", async t => {
  const { state, events } = fixture(t);
  const notify = t.mock.fn(async () => {});
  const refused = (identifier: string, status: number) => assert.rejects(
    () => reportRenewalFailureForAgent(
      "org", "agent", identifier, "Sample", { ip: null, userAgent: null }, notify,
    ),
    error => error instanceof AppError && error.status === status,
  );
  await refused("other-workspace", 404);
  for (const grant of [null, "pending", "denied", "revoked"]) {
    state.grant = grant;
    await refused(slug, 403);
  }
  state.grant = "approved";
  state.mode = "per_agent";
  await refused(slug, 403);
  assert.equal(notify.mock.callCount(), 0);
  assert.equal(events.length, 6);
  assert.ok(events.every(e => e.action === "credential.renewal_report_refused"));
});

test("a bodyless report returns only an acknowledgment and sanitizes audit headers", async t => {
  const { events } = fixture(t);
  const network = t.mock.method(globalThis, "fetch", () => assert.fail("Unexpected network access"));
  const response = await POST(new Request(url, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${generateAgentApiKey()}`,
      "X-AgentKey-Caller": "password=synthetic",
    },
  }), context);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("X-RateLimit-Limit"), "10");
  assert.match(response.headers.get("Cache-Control") ?? "", /no-store/);
  assert.deepEqual(await response.json(), { tool_id: toolId, status: "reported" });
  assert.equal(events[0].action, "credential.renewal_failed");
  assert.equal(events[0].metadata?.caller, "[redacted]");
  assert.doesNotMatch(JSON.stringify(events), /synthetic/);
  assert.equal(network.mock.callCount(), 0);
});

test("renewal endpoint rejects untrusted origins, payloads, inactive agents and excessive requests", async t => {
  const { state, events } = fixture(t);
  const headers = { Authorization: `Bearer ${generateAgentApiKey()}` };
  const blocked = new Request(url, { method: "POST", headers: { ...headers, Origin: "https://blocked.invalid" } });
  assert.equal((await OPTIONS(blocked)).status, 403);
  assert.equal((await POST(blocked, context)).status, 403);
  assert.equal((await POST(new Request(url, { method: "POST" }), context)).status, 401);
  const post = (body?: string, query = "") =>
    POST(new Request(url + query, { method: "POST", headers, body }), context);
  const payload = await post("private provider response");
  assert.equal(payload.status, 413);
  assert.doesNotMatch(await payload.text(), /private provider response/);
  assert.equal((await post(undefined, "?error=private")).status, 400);
  state.suspended = true;
  assert.equal((await post()).status, 403);
  state.suspended = false;
  state.reports = 11;
  const limited = await post();
  assert.equal(limited.status, 429);
  assert.ok(limited.headers.has("Retry-After"));
  assert.deepEqual(events.map(e => e.action), ["auth.rejected_suspended", "rate_limit.exceeded"]);
  assert.doesNotMatch(JSON.stringify(events), /private provider response/);
});
