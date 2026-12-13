import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import test from "node:test";

import {
  recordSecurityAlerts,
  securityAlertLink,
  securityAlertSummary,
} from "@/lib/security-alerts";

const now = Date.parse("2026-06-01T10:00:00Z");
const minute = 60_000;

// Node 20 has no built-in SQLite. On newer runtimes exercise the actual SQL
// against the migrated schema, including the atomic INSERT and cooldown.
type Sqlite = {
  DatabaseSync: new (path: string) => {
    exec(sql: string): void;
    prepare(sql: string): {
      run(...values: unknown[]): unknown;
      all(): { created_at: number; metadata: string; [key: string]: unknown }[];
    };
  };
};
const sqlite = process.getBuiltinModule?.("node:sqlite") as Sqlite | undefined;
const options = { skip: sqlite ? false : "requires node:sqlite" };

function fixture() {
  assert.ok(sqlite);
  const db = new sqlite.DatabaseSync(":memory:");
  const migrations = new URL("../../migrations/", import.meta.url);
  for (const file of readdirSync(migrations).sort()) {
    if (file.endsWith(".sql")) db.exec(readFileSync(new URL(file, migrations), "utf8"));
  }
  db.exec(`INSERT INTO organizations (id, name, created_at, updated_at)
    VALUES ('alpha', 'Sample A', 1, 1), ('beta', 'Sample B', 1, 1)`);
  const d1 = {
    prepare(sql: string) {
      return {
        bind(...args: unknown[]) {
          const values = Object.fromEntries(args.map((v, i) => [i + 1, v]));
          return { run: () => ({ meta: db.prepare(sql).run(values) }) };
        },
      };
    },
  };
  return {
    add(action: string, count = 1, {
      org = "alpha", actor = "first", type = "agent", time = now, sameTool = false,
    } = {}) {
      const insert = db.prepare(`INSERT INTO audit_log
        (id, organization_id, actor_type, actor_id, actor_label, action, target_id, metadata, created_at)
        VALUES (?, ?, ?, ?, 'Sensitive name', ?, ?, '{"toolName":"Sensitive tool"}', ?)`);
      for (let i = 0; i < count; i++) {
        insert.run(crypto.randomUUID(), org, type, actor, action, sameTool ? "one" : crypto.randomUUID(), time);
      }
    },
    alerts() {
      return db.prepare("SELECT * FROM audit_log WHERE action='security.alert'").all();
    },
    scan(time = now) {
      return recordSecurityAlerts(d1 as never, time);
    },
  };
}

test("alerts respect tenant, actor and time boundaries and never copy untrusted metadata", options, async () => {
  const f = fixture();
  f.add("credential.vended", 11);
  f.add("credential.vended", 8, { org: "beta" });
  f.add("credential.vended", 8, { actor: "second" });
  f.add("credential.vended", 1, { time: now - 30 * minute });
  f.add("credential.vended", 1, { time: now + minute });
  assert.equal(await f.scan(), 0);
  f.add("passkey.asserted", 1, { time: now - 29 * minute });
  assert.equal(await f.scan(), 1);
  const [alert] = f.alerts();
  assert.equal(alert.organization_id, "alpha");
  assert.equal(alert.actor_type, "system");
  assert.equal(alert.target_id, "first");
  assert.doesNotMatch(JSON.stringify(alert), /Sensitive/);
  const metadata = JSON.parse(alert.metadata);
  assert.deepEqual(metadata, { reason: "agent_reads", events: 12, targets: 12, agentId: "first" });
  assert.match(securityAlertSummary(metadata)!, /12 tools/);
  const url = new URL(securityAlertLink({ createdAt: new Date(alert.created_at), metadata }), "https://example.test");
  assert.equal(url.pathname, "/dashboard/audit");
  assert.equal(url.searchParams.get("agent_id"), "first");
  assert.equal(url.searchParams.get("from"), "2026-06-01T09:30");
  assert.equal(url.searchParams.get("to"), "2026-06-01T10:00");
});

test("retries and overlapping windows deduplicate per actor, organization and reason", options, async () => {
  const f = fixture();
  f.add("passkey.enrolled");
  assert.equal(await f.scan(), 1);
  assert.equal(await f.scan(), 0);
  f.add("passkey.enrolled", 1, { actor: "second" });
  f.add("passkey.enrolled", 1, { org: "beta" });
  f.add("otp.refused", 10);
  assert.equal(await f.scan(now + 15 * minute), 3);
  f.add("passkey.enrolled", 1, { time: now + 16 * minute });
  assert.equal(await f.scan(now + 30 * minute), 1);
  f.add("otp.refused", 10, { time: now + 345 * minute });
  assert.equal(await f.scan(now + 345 * minute), 0);
  f.add("otp.refused", 10, { time: now + 375 * minute });
  assert.equal(await f.scan(now + 375 * minute), 1);
});

test("high-volume access, key issuance and grant alerts leave ordinary work alone", options, async () => {
  const f = fixture();
  f.add("credential.admin_accessed", 4, { type: "human" });
  f.add("grant.assigned", 9, { type: "steward" });
  f.add("passkey.vended", 59, { sameTool: true });
  assert.equal(await f.scan(), 0);
  f.add("credential.admin_accessed", 1, { type: "human" });
  f.add("grant.approved", 1, { type: "steward" });
  f.add("agent.sub_key_created", 1, { type: "steward" });
  f.add("otp.vended", 1, { sameTool: true });
  assert.equal(await f.scan(), 4);
  for (const alert of f.alerts()) {
    const metadata = JSON.parse(alert.metadata);
    assert.ok(securityAlertSummary(metadata));
    if (alert.target_type !== "agent") assert.equal(metadata.agentId, null);
  }
});
