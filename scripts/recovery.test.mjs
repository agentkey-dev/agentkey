import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { Miniflare, convertV4MiniflareOptions } from "miniflare";
import { sealLegacyValue, sealVaultValue, vaultColumns } from "../app/src/lib/vault-format.ts";
import { inspectDump, requirePostQuantum, run } from "./recovery.mjs";

const legacy = randomBytes(32).toString("base64");
const v2 = randomBytes(32).toString("base64");
const marker = "synthetic-only-" + randomBytes(8).toString("hex");
const env = { PATH: process.env.PATH };
const root = join(import.meta.dirname, "..");

async function getSyntheticDumps(t) {
  const local = new Miniflare(convertV4MiniflareOptions({
    modules: true, script: "export default {}", host: "127.0.0.1",
    d1Databases: { DB: "synthetic", RESTORE: "restore" }, d1Persist: false,
  }));
  t.after(() => local.dispose());
  const db = await local.getD1Database("DB");
  const dir = join(root, "app/migrations");
  for (const file of readdirSync(dir).filter(name => name.endsWith(".sql")).sort()) {
    const statements = readFileSync(join(dir, file), "utf8").split("--> statement-breakpoint");
    await db.batch(statements.filter(sql => sql.trim()).map(sql => db.prepare(sql)));
  }
  const dump = async () => {
    const rows = await db.prepare("PRAGMA miniflare_d1_export(?,?,?);").bind(false, false).raw();
    return Buffer.from(rows[0].join("\n"));
  };
  const empty = await dump();
  await db.batch([
    db.prepare("INSERT INTO organizations (id, name, created_at, updated_at) VALUES ('org',?,0,0)").bind(marker + "\nfixture"),
    db.prepare("INSERT INTO agents (id,organization_id,name,api_key_hash,created_by_user_id,created_by_email,created_at,updated_at) VALUES ('agent','org','A','unused','u','a@example.test',0,0)"),
    db.prepare("INSERT INTO tools (id,organization_id,config_key,name,auth_type,credential_mode,added_by_user_id,added_by_email,created_at,updated_at) VALUES ('tool','org','sample','Sample','login','shared','u','a@example.test',0,0)"),
    db.prepare("INSERT INTO access_grants (id,organization_id,agent_id,tool_id,requested_at,created_at,updated_at) VALUES ('grant','org','agent','tool',0,0,0)"),
    db.prepare("INSERT INTO organization_notification_settings (organization_id,updated_by_user_id,updated_by_email,created_at,updated_at) VALUES ('org','u','a@example.test',0,0)"),
    db.prepare("INSERT INTO tool_passkeys (id,organization_id,tool_id,rp_id,credential_id,public_key_fingerprint,private_key_encrypted,enrolled_by_actor_type,enrolled_by_actor_id,enrolled_by_actor_label,created_at,updated_at) VALUES ('pk','org','tool','example.test','id','demo','temporary','human','u','demo',0,0)"),
  ]);
  for (const { table, field, keys } of vaultColumns) {
    const row = await db.prepare(`SELECT * FROM ${table}`).first();
    const context = [table, field, ...keys.map(k => row[k] ?? "")];
    await db.prepare(`UPDATE ${table} SET ${field}=?`).bind(sealVaultValue(marker, context, v2)).run();
  }
  const current = await dump();
  await db.prepare("UPDATE tools SET credential_encrypted=?").bind(sealLegacyValue(marker, legacy)).run();
  return { empty, current, mixed: await dump(), db, restore: await local.getD1Database("RESTORE") };
}

test("classical age archives remain readable but new writes refuse a downgrade", async t => {
  const dir = mkdtempSync(join(tmpdir(), "agentkey-classical-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const identity = join(dir, "identity.txt");
  execFileSync("age-keygen", ["-pq=false", "-o", identity], { env, stdio: "ignore" });
  const recipient = execFileSync("age-keygen", ["-y", identity], { env, encoding: "utf8" }).trim();
  const archive = join(dir, "db.sql.age");
  const key = join(dir, "v2.age");
  const { current } = await getSyntheticDumps(t);
  const network = t.mock.method(globalThis, "fetch", () => assert.fail("Unexpected network access"));
  for (const command of ["backup", "snapshot", "escrow"]) {
    const options = command === "backup" ? ["--allow-d1-maintenance"] : [];
    await assert.rejects(run([command, recipient, archive, ...options]), /post-quantum/);
    assert.equal(existsSync(archive), false);
  }
  for (const [file, input] of [[archive, current], [key, v2]]) {
    const ciphertext = execFileSync("age", ["-e", "-r", recipient], { env, input });
    assert.throws(() => requirePostQuantum(ciphertext), /post-quantum/);
    writeFileSync(file, ciphertext, { mode: 0o600 });
  }
  await run(["verify", identity, archive, "--v2", key]);
  assert.equal(network.mock.callCount(), 0);
});

test("disposable D1 → hybrid age backup → offline SQLite restore and field authentication", async t => {
  const dir = mkdtempSync(join(tmpdir(), "agentkey-drill-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const identity = join(dir, "identity.txt");
  execFileSync("age-keygen", ["-pq", "-o", identity], { env, stdio: "ignore" });
  const recipient = execFileSync("age-keygen", ["-y", identity], { env, encoding: "utf8" }).trim();
  const archive = join(dir, "db.sql.age");
  const old = join(dir, "legacy.age");
  const active = join(dir, "v2.age");
  const cli = (args, success, input) => {
    const result = spawnSync(process.execPath, [join(root, "scripts/recovery.mjs"), ...args], { env, input, encoding: "utf8" });
    assert.equal(result.status, success ? 0 : 1);
    for (const value of [marker, v2, legacy]) assert.ok(!(result.stdout + result.stderr).includes(value));
    return result.stdout;
  };

  const { empty, current, mixed, db, restore } = await getSyntheticDumps(t);
  assert.throws(() => inspectDump(empty, { v2 }), /Empty vault/);
  assert.deepEqual(inspectDump(current, { v2 }), { legacy: 0, v2: 7 });
  assert.throws(() => inspectDump(mixed, { v2 }));
  assert.throws(() => inspectDump(current, { v2: legacy }));
  assert.throws(() => inspectDump(Buffer.from(current.toString().replace("example.test','id'", "other.test','id'")), { v2 }));
  const append = sql => inspectDump(Buffer.concat([current, Buffer.from(sql)]), { v2 });
  assert.throws(() => append("INSERT INTO access_grants (id,organization_id,agent_id,tool_id,requested_at,created_at,updated_at) VALUES ('g2','org','absent','tool',0,0,0);"), /Broken references/);
  assert.throws(() => append("ATTACH ':memory:' AS extra;"), /authorized/);
  assert.throws(() => append("PRAGMA temp_store=FILE;"), /authorized/);

  cli(["escrow", recipient, old], true, legacy + "\n");
  cli(["escrow", recipient, active], true, v2);
  cli(["escrow", recipient, active], false, legacy);
  cli(["escrow", recipient, archive], false, "invalid");
  cli(["backup", recipient, archive], false);
  assert.equal(existsSync(archive), false);

  // The only export in this test is a stubbed D1 poll with a disposable token.
  const prior = process.env.CLOUDFLARE_API_TOKEN;
  process.env.CLOUDFLARE_API_TOKEN = "synthetic";
  t.after(() => {
    if (prior === undefined) delete process.env.CLOUDFLARE_API_TOKEN;
    else process.env.CLOUDFLARE_API_TOKEN = prior;
  });
  const signedUrl = "https://storage.example.test/synthetic.sql";
  let calls = 0;
  const mock = t.mock.method(globalThis, "fetch", async (url, opts) => {
    calls++;
    assert.equal(opts.redirect, "error");
    if (calls === 3) {
      assert.equal(String(url), signedUrl);
      assert.equal(opts.headers, undefined);
      return new Response(mixed);
    }
    assert.equal(opts.headers.Authorization, "Bearer synthetic");
    assert.equal(JSON.parse(opts.body).current_bookmark, calls === 1 ? undefined : "test");
    return Response.json({ success: true, result: calls === 1
      ? { success: true, status: "active", at_bookmark: "test" }
      : { success: true, status: "complete", result: { signed_url: signedUrl } },
    });
  });
  await run(["backup", recipient, archive, "--allow-d1-maintenance"]);
  assert.equal(calls, 3);
  assert.equal(statSync(archive).mode & 0o777, 0o600);
  assert.ok(!readFileSync(archive).includes(marker));

  const verify = ["verify", identity, archive, "--legacy", old, "--v2", active];
  assert.match(cli(verify, true), /legacy: 1, v2: 6/);
  cli(["verify", identity, archive, "--v2", active], false);
  cli(["verify", identity, archive, "--legacy", active, "--v2", old], false);
  await db.prepare("CREATE TABLE d1_migrations (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT UNIQUE, applied_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP)").run();
  await db.prepare("INSERT INTO d1_migrations(name) VALUES ('test')").run();
  await db.prepare("INSERT INTO rate_limit_buckets VALUES ('synthetic-skip',0,0,0,0)").run();
  const snapshot = join(dir, "snapshot.sql.age");
  let fault;
  mock.mock.mockImplementation(async (url, opts) => {
    assert.ok(url.endsWith("/query"));
    const { sql } = JSON.parse(opts.body);
    const result = await db.prepare(sql).all();
    if (fault && sql.includes("'row'")) {
      const index = result.results.findIndex(r => r.kind === fault);
      assert.ok(index >= 0);
      result.results.splice(index, 1);
    }
    return Response.json({ success: true, result: [result] });
  });
  const args = ["snapshot", recipient, snapshot];
  for (fault of ["row", "count", "schema"]) {
    await assert.rejects(() => run(args), /Incomplete snapshot/);
    assert.equal(existsSync(snapshot), false);
  }
  fault = null;
  await run(args);
  for (const file of [archive, snapshot, old, active]) {
    const info = JSON.parse(execFileSync("age-inspect", ["--json", file], { env }));
    assert.equal(info.postquantum, "yes");
    assert.deepEqual(info.stanza_types, ["mlkem768x25519"]);
  }
  const sql = execFileSync("age", ["-d", "-i", identity, snapshot], { env, encoding: "utf8" });
  assert.ok(sql.includes('CREATE TABLE `rate_limit_buckets`'));
  assert.ok(sql.includes('INSERT INTO "d1_migrations"'));
  assert.ok(!sql.includes('synthetic-skip'));
  // Test actual replay in an isolated D1 database as well as native SQLite.
  const statements = sql.split(";\n").map(stmt => restore.prepare(stmt));
  await restore.batch(statements);
  for (const table of ["organizations", "tools", "agents", "access_grants",
    "tool_passkeys", "organization_notification_settings", "d1_migrations"]) {
    const read = async source => (await source.prepare(`SELECT * FROM ${table}`).all()).results;
    assert.deepEqual(await read(restore), await read(db));
  }
  assert.equal((await restore.prepare("SELECT count(*) AS n FROM rate_limit_buckets").first()).n, 0);
  assert.match(cli(["verify", identity, snapshot, "--legacy", old, "--v2", active], true), /legacy: 1, v2: 6/);

  const bytes = readFileSync(archive);
  bytes[bytes.length - 1] ^= 1;
  writeFileSync(archive, bytes);
  cli(verify, false);
});

test("rotation authenticates every field before writing, preserves concurrent edits and resumes", async t => {
  const {rotate} = await import("./vault-rotate.mjs");
  const {db} = await getSyntheticDumps(t);
  const keys = {legacy, v2};
  for (const {table, field} of vaultColumns) {
    await db.prepare(`UPDATE ${table} SET ${field} = ?`).bind(sealLegacyValue(marker, legacy)).run();
  }
  const execute = async (sql, params = []) => {
    const statement = db.prepare(sql);
    return params.length ? statement.bind(...params).run() : statement.all();
  };
  assert.deepEqual(await rotate(execute, keys, false), {checked: 7, pending: 7});
  await db.prepare("UPDATE organization_notification_settings SET discord_webhook_encrypted = 'invalid'").run();
  await assert.rejects(rotate(execute, keys, true));
  await db.prepare("UPDATE organization_notification_settings SET discord_webhook_encrypted = ?")
    .bind(sealLegacyValue(marker, legacy)).run();
  const concurrent = sealLegacyValue("new synthetic value", legacy);
  assert.deepEqual(await rotate(execute, keys, false), {checked: 7, pending: 7});
  await assert.rejects(rotate(async (sql, params) => {
    if (sql.startsWith("UPDATE access_grants SET credential_encrypted")) {
      await db.prepare("UPDATE access_grants SET credential_encrypted = ?").bind(concurrent).run();
    }
    return execute(sql, params);
  }, keys, true));
  assert.ok((await db.prepare("SELECT credential_encrypted FROM access_grants").first("credential_encrypted")) === concurrent);
  assert.deepEqual(await rotate(execute, keys, true), {checked: 7, rotated: 5, pending: 0});
  assert.deepEqual(await rotate(execute, {v2}, true), {checked: 7, rotated: 0, pending: 0});
});
