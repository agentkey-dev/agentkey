import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import test from "node:test";
import { drizzle } from "drizzle-orm/d1";
import { convertV4MiniflareOptions, Miniflare } from "miniflare";

import { PATCH } from "@/app/api/admin/agents/[agentId]/route";
import { agentClientIp, matchesRestriction, normalizeRestriction, restrictionChange } from "@/lib/agent-ip";
import { generateAgentApiKey, hashAgentApiKey } from "@/lib/agent-keys";
import { requireAgentRequestContext } from "@/lib/auth/agent";
import * as schema from "@/lib/db/schema";
import { sendIpAlerts } from "@/lib/ip-alerts";
import { recordSecurityAlerts } from "@/lib/security-alerts";
import { changeAgentRestriction } from "@/lib/services/agent-ip";

const dual = "203.0.113.7, 2001:db8:0:1::/64";

test("exact addresses, canonical IPv6 and explicit /64 only", () => {
  assert.equal(normalizeRestriction("2001:0DB8:0:1::/64,203.0.113.7"), dual);
  const peer = (value: string) => agentClientIp(new Headers({ "cf-connecting-ip": value }));
  assert.equal(peer("2001:0DB8:0:1:0000:0:0:8"), "2001:db8:0:1::8");
  assert.equal(matchesRestriction("2001:db8:0:1::8", peer("2001:db8:0:1::9")), false);
  assert.equal(matchesRestriction(dual, peer("2001:db8:0:1:ffff:ffff:ffff:ffff")), true);
  assert.equal(matchesRestriction(dual, peer("2001:db8:0:10::1")), false);
  assert.equal(matchesRestriction(dual, peer("203.0.113.7")), true);
  assert.equal(matchesRestriction("invalid, 203.0.113.7", peer("203.0.113.7")), false);
  for (const bad of ["", " ", "127.1", "1.1.1.01", "0.0.0.0/0", "203.0.113.1/64",
    "2001:db8::1/64", "2001:db8::/32", "::1%lo", "a::b::c", "one.test", "1.2.3.4,",
    "1.2.3.4,1.2.3.5", "::1,::2", "2a06:98c0:3600::103"]) {
    assert.equal(restrictionChange.safeParse({ previous: null, restriction: bad }).success, false, bad);
  }
  assert.equal(restrictionChange.safeParse({ previous: null }).success, false);
  assert.equal(peer("2a06:98c0:3600::103"), null);
});

test("a bearer key alone cannot edit the IP restriction", async () => {
  const response = await PATCH(new Request("https://example.test/api/admin/agents/a", {
    method: "PATCH", headers: { authorization: `Bearer ${generateAgentApiKey()}` },
  }), { params: Promise.resolve({ agentId: "a" }) });
  assert.equal(response.status, 403);
});

test("D1 enforces restrictions for root and sub-keys, audits changes and alerts only the right admins", async t => {
  const mf = new Miniflare(convertV4MiniflareOptions({
    modules: true, script: "export default {}", host: "127.0.0.1",
    d1Databases: { DB: "ip" }, d1Persist: false,
  }));
  const oldDb = globalThis.__toolProvisioningDb;
  const oldRate = globalThis.__toolProvisioningRateLimitD1;
  t.after(async () => {
    globalThis.__toolProvisioningDb = oldDb;
    globalThis.__toolProvisioningRateLimitD1 = oldRate;
    await mf.dispose();
  });
  const db = await mf.getD1Database("DB") as unknown as D1Database;
  const dir = new URL("../../migrations/", import.meta.url);
  for (const file of readdirSync(dir).filter(name => name.endsWith(".sql")).sort()) {
    const statements = readFileSync(new URL(file, dir), "utf8").split("--> statement-breakpoint");
    await db.batch(statements.filter(sql => sql.trim()).map(sql => db.prepare(sql)));
  }
  const orm = drizzle(db, { schema });
  globalThis.__toolProvisioningDb = orm;
  globalThis.__toolProvisioningRateLimitD1 = db;
  for (const id of ["home", "other"]) {
    await orm.insert(schema.organizations).values({ id, name: id });
    await orm.insert(schema.users).values({ id, email: id + "@example.test" });
    await orm.insert(schema.organizationMemberships).values({ id, organizationId: id, userId: id });
  }
  const root = generateAgentApiKey();
  const sub = generateAgentApiKey();
  const common = { organizationId: "home", createdByUserId: "home", createdByEmail: "home@example.test" };
  await orm.insert(schema.agents).values({ ...common, id: "agent", name: "Sensitive", apiKeyHash: hashAgentApiKey(root) });
  await orm.insert(schema.agentKeys).values({
    ...common, agentId: "agent", keyPrefix: "synthetic", label: "runner", keyHash: hashAgentApiKey(sub),
  });
  const auth = (key: string, ip?: string) => requireAgentRequestContext(new Request("https://example.test/api/me", {
    headers: {
      authorization: `Bearer ${key}`, "x-forwarded-for": "203.0.113.7", "x-real-ip": "203.0.113.7",
      ...(ip ? { "cf-connecting-ip": ip } : {}),
    },
  }));
  const change = (previous: string | null, restriction: string | null, id = "home") =>
    changeAgentRestriction(db, { organization: { id }, userId: id, userEmail: id + "@example.test" },
      "agent", { previous, restriction });
  await auth(root);
  await assert.rejects(change(null, dual, "other"), { status: 409 });
  await change(null, dual);
  await assert.rejects(change(null, null), { status: 409 });
  assert.equal((await orm.select().from(schema.auditLog)).length, 1);
  for (const key of [root, sub]) {
    for (const ip of [undefined, "192.0.2.1", "203.0.113.7, 192.0.2.1", "2001:db8:0:2::1"]) {
      await assert.rejects(auth(key, ip), { status: 403 });
    }
  }
  assert.equal((await orm.query.agentKeys.findFirst())?.lastUsedAt, null);
  assert.equal((await auth(sub, "203.0.113.7")).keyLabel, "runner");
  await auth(root, "2001:db8:0:1::1234");
  const now = Date.now();
  assert.equal(await recordSecurityAlerts(db, now), 1);
  const messages: string[] = [];
  const env = {
    DB: db, APP_URL: "https://example.test", AUTH_EMAIL_FROM: "system@example.test",
    EMAIL: { async send({ to, text }: { to: string; text: string }) {
      assert.equal(to, "home@example.test");
      messages.push(text);
    } } as unknown as SendEmail,
  };
  await Promise.all([sendIpAlerts(env, now), sendIpAlerts(env, now)]);
  await sendIpAlerts(env, now + 20 * 60_000);
  assert.equal(messages.length, 1);
  assert.match(messages[0], /agents\?selected=agent/);
  assert.doesNotMatch(messages[0], /Sensitive|192\.0\.2/);
  const logs = await orm.select().from(schema.auditLog);
  assert.equal(logs.filter(l => l.action === "auth.ip_blocked").length, 8);
  assert.ok(logs.some(l => l.metadata?.keyLabel === "runner"));
  assert.ok(!JSON.stringify(logs).includes(root) && !JSON.stringify(logs).includes(sub));
  await orm.insert(schema.auditLog).values({
    organizationId: "home", actorType: "agent", actorId: "agent", actorLabel: "Sample",
    action: "credential.vended", metadata: { ip: "203.0.113.7" },
  });
  assert.deepEqual(await change(dual, "192.0.2.1"), { confirmImpact: true });
  await auth(root, "203.0.113.7");
  await changeAgentRestriction(db, {
    organization: { id: "home" }, userId: "home", userEmail: common.createdByEmail,
  }, "agent", { previous: dual, restriction: "192.0.2.1", confirmImpact: true });
  await auth(root, "192.0.2.1");
  await change("192.0.2.1", null);
  await auth(root);
});
