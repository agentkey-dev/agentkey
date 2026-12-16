import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import test from "node:test";

import {
  prioritizeSecurityAlerts,
  recordSecurityAlerts,
  securityAlertLink,
  securityAlertPriority,
  securityAlertSummary,
} from "@/lib/security-alerts";

const now = Date.parse("2026-06-01T10:00:00Z");
const minute = 60_000;
const day = 24 * 60 * minute;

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

test("agent_reads suppresses routine high-throughput peaks against prior 7-day baseline but alerts on 2x spikes", options, async () => {
  const f = fixture();
  // Seed 7 prior days of steady multi-tool bursts (80 reads across 15 distinct tools per day).
  for (let d = 1; d <= 7; d++) {
    const t = now - d * day - 15 * minute;
    f.add("credential.vended", 14, { time: t });
    f.add("credential.vended", 66, { time: t, sameTool: true });
  }
  // Routine window matching historical daily peak (80 reads, 15 tools) does not alert.
  f.add("credential.vended", 14, { time: now - 5 * minute });
  f.add("credential.vended", 66, { time: now - 5 * minute, sameTool: true });
  assert.equal(await f.scan(), 0);

  // Another agent in the same org with no baseline still alerts at the static floor.
  f.add("credential.vended", 12, { actor: "second", time: now - 5 * minute });
  assert.equal(await f.scan(), 1);

  // A 2x spike in distinct tools (>= 30) on the high-volume agent still alerts.
  f.add("credential.vended", 15, { time: now - 2 * minute });
  assert.equal(await f.scan(), 1);
  const firstAlert = f.alerts().find((a) => a.target_id === "first");
  assert.ok(firstAlert);
  assert.deepEqual(JSON.parse(firstAlert.metadata), {
    reason: "agent_reads",
    events: 95,
    targets: 30,
    agentId: "first",
  });

  // After cooldown, a >= 2x spike in total read volume on one tool also alerts
  // (accounting for the 95-event window 7h earlier entering day 0 -> ~82.1 avg peak -> ~164.3 threshold).
  const later = now + 7 * 60 * minute;
  f.add("credential.vended", 170, { time: later - 5 * minute, sameTool: true });
  assert.equal(await f.scan(later), 1);
});

test("agent_reads baseline resists single-day poisoning and tracks events and tools independently", options, async () => {
  const f = fixture();
  // One anomalous day yesterday cannot inflate a quiet agent's 7-day baseline above the floor.
  f.add("credential.vended", 200, { time: now - day, sameTool: true });
  f.add("credential.vended", 60, { time: now - 5 * minute, sameTool: true });
  assert.equal(await f.scan(), 1);

  // Steady high single-tool read volume does not suppress a sudden 12-tool sweep.
  const f2 = fixture();
  for (let d = 1; d <= 7; d++) {
    f2.add("credential.vended", 80, { time: now - d * day - 15 * minute, sameTool: true });
  }
  f2.add("credential.vended", 80, { time: now - 5 * minute, sameTool: true });
  assert.equal(await f2.scan(), 0);
  f2.add("credential.vended", 12, { time: now - 2 * minute });
  assert.equal(await f2.scan(), 1);
});

test("prioritizeSecurityAlerts keeps high-severity alerts ahead of routine agent_reads", () => {
  const make = (id: string, reason: string, offsetMinutes: number) => ({
    id,
    createdAt: new Date(now + offsetMinutes * minute),
    metadata: { reason, events: 1, targets: 1 },
  });
  const alerts = [
    make("reads-3", "agent_reads", 60),
    make("reads-2", "agent_reads", 40),
    make("reads-1", "agent_reads", 20),
    make("refusals", "refusals", 10),
    make("ip", "ip_blocked", 5),
    make("key", "new_key", 15),
  ];
  assert.ok(securityAlertPriority({ reason: "ip_blocked" }) > securityAlertPriority({ reason: "refusals" }));
  assert.ok(securityAlertPriority({ reason: "refusals" }) > securityAlertPriority({ reason: "agent_reads" }));
  assert.deepEqual(
    prioritizeSecurityAlerts(alerts, 3).map((a) => a.id),
    ["key", "ip", "refusals"],
  );
  assert.deepEqual(
    prioritizeSecurityAlerts([make("r1", "agent_reads", 1), make("r2", "agent_reads", 2)], 3).map((a) => a.id),
    ["r2", "r1"],
  );
});
