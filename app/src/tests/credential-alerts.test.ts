import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import test, { type TestContext } from "node:test";
import { convertV4MiniflareOptions, Miniflare } from "miniflare";

import { runCredentialAlerts } from "@/lib/credential-alerts";
import { webhookContext } from "@/lib/crypto";
import { sealVaultValue } from "@/lib/vault-format";
import { drizzle } from "drizzle-orm/d1";
import * as schema from "@/lib/db/schema";
import { upsertNotificationSettings } from "@/lib/services/notifications";

const start = Date.UTC(2026, 11, 1, 10);
const day = 86_400_000;

async function fixture(t: TestContext) {
  const local = new Miniflare(convertV4MiniflareOptions({
    modules: true, script: "export default {}", host: "127.0.0.1",
    d1Databases: { DB: "alerts" }, d1Persist: false,
  }));
  t.after(() => local.dispose());
  const db = await local.getD1Database("DB") as unknown as D1Database;
  const dir = new URL("../../migrations/", import.meta.url);
  for (const file of readdirSync(dir).filter(name => name.endsWith(".sql")).sort()) {
    const statements = readFileSync(new URL(file, dir), "utf8").split("--> statement-breakpoint");
    await db.batch(statements.filter(sql => sql.trim()).map(sql => db.prepare(sql)));
  }
  const run = (sql: string, ...args: (number | string | null)[]) =>
    db.prepare(sql).bind(...args).run();
  const fail = new Set<string>();
  const messages: { channel: string; to: string; text: string }[] = [];
  const key = randomBytes(32).toString("base64");
  const env = {
    DB: db, APP_URL: "https://example.test", VAULT_MODE: "v2", ENCRYPTION_KEY_V2: key,
    AUTH_EMAIL_FROM: "system@example.test",
    EMAIL: { async send({ to, text }: { to: string; text: string }) {
      messages.push({ channel: "email", to, text });
      if (fail.has(to)) throw Error("secret remote error");
    } } as unknown as SendEmail,
  };
  const scan = (now: number, report?: { organizationId: string; toolId: string }) =>
    runCredentialAlerts(env, now, report, async (channel, to, text) => {
      messages.push({ channel, to, text });
      return fail.has(channel)
        ? { provider: channel, status: "failed", error: "secret remote error", attemptedAt: new Date(now) }
        : { provider: channel, status: "success", error: null, attemptedAt: new Date(now) };
    });
  const hook = (org: string, channel: "slack" | "discord") =>
    sealVaultValue(`synthetic-${org}-${channel}`, webhookContext(channel, org), key);
  for (const org of ["alpha", "beta"]) {
    await run("INSERT INTO organizations (id, name, created_at, updated_at) VALUES (?, ?, 1, 1)", org, org);
    await run("INSERT INTO users (id, email, created_at, updated_at) VALUES (?, ?, 1, 1)", org, org+"@example.test");
    await run(`INSERT INTO organization_memberships (id, organization_id, user_id, created_at, updated_at)
      VALUES (?, ?, ?, 1, 1)`, org, org, org);
    await run(`INSERT INTO tools (id, organization_id, config_key, name, auth_type, credential_mode,
      credential_encrypted, added_by_user_id, added_by_email, created_at, updated_at)
      VALUES (?, ?, 'mail', ?, 'oauth_token','shared','never-read-this','u','a@example.test',1,1)`,
      org, org, org+" Mail @everyone\n<@here>");
    await run(`INSERT INTO organization_notification_settings (organization_id, steward_managed,
      slack_webhook_encrypted, discord_webhook_encrypted, updated_by_user_id, updated_by_email, created_at, updated_at)
      VALUES (?, 1, ?, ?, 'u','a@example.test',1,1)`, org, hook(org, "slack"), hook(org, "discord"));
  }
  const report = (org: string, when: number) => run(`INSERT INTO audit_log
    (id,organization_id,actor_id,actor_type,actor_label,action,target_type,target_id,created_at)
    VALUES (?,?,'actor','agent','Agent','credential.renewal_failed','tool',?,?)`,
    crypto.randomUUID(), org, org, when);
  return { db, run, messages, fail, scan, report };
}

test("scheduled alerts use the current threshold, honor opt-ins and deduplicate concurrent scans", async t => {
  const { run, scan, messages } = await fixture(t);
  await run("UPDATE tools SET credential_expires_at = ?", start + 14 * day);
  assert.equal((await scan(start)).attempted, 0);
  await run("UPDATE organization_notification_settings SET expiry_email = 1 WHERE organization_id='alpha'");
  assert.equal((await scan(start - 1)).attempted, 0);
  await Promise.all([scan(start), scan(start), scan(start)]);
  assert.equal(messages.length, 1);
  assert.equal(messages[0].to, "alpha@example.test");
  assert.match(messages[0].text, /alpha Mail/);
  assert.match(messages[0].text, /dashboard\/tools\?selected=alpha/);
  assert.doesNotMatch(messages[0].text, /beta|never-read-this|@everyone|<@|synthetic/);
  for (const offset of [11, 13, 14]) {
    const time = start + offset * day;
    assert.equal((await scan(time - 1)).attempted, 0);
    assert.equal((await scan(time)).attempted, 1);
    assert.equal((await scan(time)).attempted, 0);
  }
  assert.match(messages.at(-1)!.text, /stopped/);
  await run("UPDATE tools SET credential_expires_at = ?", start + 15 * day);
  assert.equal((await scan(start + 14 * day)).attempted, 1);
  await run("UPDATE tools SET credential_expires_at = NULL");
  assert.equal((await scan(start + 15 * day)).attempted, 0);
});

test("one failed destination retries independently with no secrets recorded", async t => {
  const { run, db, scan, messages, fail } = await fixture(t);
  await run("UPDATE tools SET credential_expires_at = ?", start + 3600000);
  await run("UPDATE tools SET credential_mode='per_agent' WHERE id='beta'");
  await run("UPDATE organization_notification_settings SET expiry_email=1, expiry_discord=1, expiry_slack=1");
  fail.add("discord");
  fail.add("alpha@example.test");
  assert.deepEqual(await scan(start), { attempted: 3, failed: 2 });
  assert.deepEqual(messages.map(x => x.to).sort(),
    ["alpha@example.test", "synthetic-alpha-discord", "synthetic-alpha-slack"]);
  assert.equal((await scan(start + 1)).attempted, 0);
  fail.clear();
  await run("DELETE FROM organization_memberships WHERE organization_id='alpha'");
  assert.deepEqual(await scan(start + 900000), { attempted: 1, failed: 0 });
  assert.equal(messages.at(-1)?.channel, "discord");
  const events = await db.prepare("SELECT * FROM audit_log").all();
  assert.equal(events.results.length, 4);
  assert.doesNotMatch(JSON.stringify(events.results), /secret remote|synthetic|@example|never-read-this/);
  assert.equal((await scan(start + 1_800_000)).attempted, 0);
});

test("an agent report sends only for its tool, recovers on cron and stops after rotation", async t => {
  const { report, run, scan, messages } = await fixture(t);
  await run("UPDATE organization_notification_settings SET expiry_email=1");
  await report("alpha", start);
  await report("beta", start);
  const target = { organizationId: "alpha", toolId: "alpha" };
  assert.equal((await scan(start, target)).attempted, 1);
  assert.equal(messages[0].to, "alpha@example.test");
  assert.match(messages[0].text, /agent reported a failed renewal/);
  await report("alpha", start + 1);
  assert.equal((await scan(start + 1, target)).attempted, 0);
  assert.equal((await scan(start + 2)).attempted, 1);
  assert.equal(messages.at(-1)?.to, "beta@example.test");
  await run("UPDATE tools SET credential_last_rotated_at=? WHERE id='alpha'", start + 3);
  assert.equal((await scan(start + 4)).attempted, 0);
  await report("alpha", start + 5);
  assert.equal((await scan(start + 5)).attempted, 1);
  await report("alpha", start + day + 6);
  assert.equal((await scan(start + day + 6)).attempted, 1);
});

test("email-only settings work without webhooks, omitted switches persist, unconfigured hooks fail", async t => {
  const { db, run, scan } = await fixture(t);
  const previous = globalThis.__toolProvisioningDb;
  t.after(() => { globalThis.__toolProvisioningDb = previous; });
  globalThis.__toolProvisioningDb = drizzle(db, { schema });
  await run("DELETE FROM organization_notification_settings");
  const actor = { actorId: "alpha", actorEmail: "alpha@example.test" };
  const save = (options: Parameters<typeof upsertNotificationSettings>[1]) =>
    upsertNotificationSettings("alpha", options, actor);
  await assert.rejects(save({ expirySlack: true }), /Slack webhook/);
  await assert.rejects(save({ expiryDiscord: true }), /Discord webhook/);
  assert.ok((await save({ expiryEmail: true })).expiryEmail);
  assert.ok((await save({ stewardManaged: true })).expiryEmail);
  await run("UPDATE tools SET credential_expires_at = ?", start + day * 2);
  assert.equal((await scan(start)).attempted, 1);
  await save({ expiryEmail: false });
  assert.equal((await scan(start + day)).attempted, 0);
});

test("failed destinations wait their turn so a full retry batch cannot starve the next one", async t => {
  const { run, scan, messages, fail } = await fixture(t);
  await run("UPDATE organization_notification_settings SET expiry_email = 1 WHERE organization_id='alpha'");
  await run(`WITH RECURSIVE seq(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM seq WHERE i<25)
    INSERT INTO tools (id, organization_id, config_key, name, auth_type, credential_mode,
      credential_expires_at, added_by_user_id, added_by_email, created_at, updated_at)
    SELECT printf('item%02d',i), 'alpha', 'mail-'||i, 'Mail', 'oauth_token','shared',?,'u','a@example.test',1,1 FROM seq`,
    start + day);
  fail.add("alpha@example.test");
  for (let i = 0; i < 4; i++) await scan(start + i * 900000);
  assert.equal(messages.filter(({ text }) => text.includes("selected=item25")).length, 2);
});
