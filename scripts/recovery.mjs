// Node 24.12+, age 1.3+ with age-inspect. No npm dependencies or application environment needed.
import { spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
  existsSync, linkSync, readFileSync, realpathSync, rmSync, writeFileSync,
} from "node:fs";
import { basename, dirname, join, resolve, sep } from "node:path";
import { constants as sqlite, DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import { openVaultValue, vaultColumns } from "../app/src/lib/vault-format.ts";

const root = realpathSync(join(import.meta.dirname, ".."));
const maxBytes = 256 * 1024 * 1024;
const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

// Suppress raw errors. API exceptions can contain signed URLs, SQL or key material.
class RecoveryError extends Error {}
function check(ok, message) {
  if (!ok) throw new RecoveryError(message);
}

function runAge(command, args, input) {
  const result = spawnSync(command, args, {
    input, maxBuffer: maxBytes + 1024 * 1024, timeout: 120_000,
    env: { PATH: process.env.PATH }, stdio: ["pipe", "pipe", "ignore"],
  });
  check(result.status === 0 && result.stdout?.length, `Check ${command}, recipient, identity, file integrity and size.`);
  return result.stdout;
}

// Check the emitted header as well as the supplied recipient. An additional
// classical recipient would leave a second way to open the same archive.
export function requirePostQuantum(ciphertext) {
  const info = JSON.parse(runAge("age-inspect", ["--json"], ciphertext));
  const types = info.stanza_types;
  check(info.postquantum === "yes" && Array.isArray(types) &&
    types.length === 1 && types[0] === "mlkem768x25519",
    "Expected a single native post-quantum age recipient in the archive.");
}

function parseKey(bytes) {
  const raw = utf8.decode(bytes).replace(/\r?\n$/, "");
  check(!/[\r\n\0]/.test(raw) &&
    (Buffer.byteLength(raw) === 32 ||
     (/^[A-Za-z0-9+/_-]{43}=?$/.test(raw) && Buffer.from(raw, "base64").length === 32)),
    "Expected one 32-byte vault key, raw or base64.");
  return raw;
}

// Never create a partially written backup at its final path, or replace a prior copy.
function publish(target, ciphertext) {
  const partial = join(dirname(target), `.${randomUUID()}.age`);
  try {
    writeFileSync(partial, ciphertext, { flag: "wx", mode: 0o600, flush: true });
    linkSync(partial, target);
  } finally {
    rmSync(partial, { force: true });
  }
  console.log("Encrypted archive SHA-256", createHash("sha256").update(ciphertext).digest("hex"));
}

function access() {
  const { account_id, d1_databases } = JSON.parse(readFileSync(join(root, "app/wrangler.jsonc"), "utf8"));
  const db = d1_databases.find((item) => item.binding === "DB");
  const token = process.env.CLOUDFLARE_API_TOKEN;
  check(token && /^[0-9a-f]{32}$/.test(account_id) && /^[0-9a-f-]{36}$/.test(db?.database_id),
    "Check the Cloudflare token and pinned DB in app/wrangler.jsonc.");

  return { token, endpoint: `https://api.cloudflare.com/client/v4/accounts/${account_id}/d1/database/${db.database_id}` };
}

async function download() {
  const { endpoint, token } = access();
  // Wrangler prints the signed download URL and writes raw SQL. Poll the same
  // endpoint directly and keep the authorization header off the storage request.
  const options = { redirect: "error", signal: AbortSignal.timeout(300_000) };
  let bookmark;
  while (true) {
    const response = await fetch(endpoint + "/export", {
      ...options, method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ output_format: "polling", current_bookmark: bookmark }),
    });
    check(response.ok, "D1 export request failed.");
    const { success, result } = await response.json();
    check(success && result?.success, "D1 export failed.");
    if (result.status === "complete") {
      const url = new URL(result.result.signed_url);
      check(url.protocol === "https:", "Invalid export URL.");
      const sql = await fetch(url, options);
      check(sql.ok, "D1 download failed.");
      const chunks = [];
      let size = 0;
      for await (const chunk of sql.body) {
        size += chunk.length;
        check(size <= maxBytes, "D1 dump exceeds the 256 MiB local recovery limit.");
        chunks.push(chunk);
      }
      return Buffer.concat(chunks, size);
    }
    check(result.status === "active" && result.at_bookmark, "D1 export interrupted.");
    bookmark = result.at_bookmark;
    await delay(250);
  }
}

// One SELECT for the entire snapshot. A preliminary schema query supplies the
// column list. Counts and schema are returned again inside the data statement.
async function query(sql) {
  check(Buffer.byteLength(sql) < 100_000, "Snapshot exceeds D1 SQL limits.");
  const { endpoint, token } = access();
  const response = await fetch(endpoint + "/query", {
    method: "POST", redirect: "error", signal: AbortSignal.timeout(45_000),
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify({ sql }),
  });
  check(response.ok, "D1 snapshot request failed.");
  const { success, result } = await response.json();
  check(success && result?.length === 1 && result[0].success && Array.isArray(result[0].results),
    "D1 snapshot query failed.");
  return result[0].results;
}

// D1 permits at most five terms per compound SELECT.
function union(terms) {
  if (terms.length <= 5) return terms.join(" UNION ALL ");
  const groups = [];
  for (let i = 0; i < terms.length; i += 5) {
    groups.push(`SELECT * FROM (${union(terms.slice(i, i + 5))})`);
  }
  return union(groups);
}

const schemaWhere = "FROM sqlite_schema WHERE sql IS NOT NULL AND name NOT GLOB 'sqlite_*' AND name NOT GLOB '_cf_*'";
const schemaTerms = [
  `SELECT 'schema' AS kind, name AS src, json_array(type,sql) AS data ${schemaWhere}`,
  `SELECT 'total', '', count(*) ${schemaWhere}`,
];

function schemaOf(records) {
  const definitions = records.filter(r => r.kind === "schema").map(r => r.data).sort();
  const totals = records.filter(r => r.kind === "total");
  check(totals.length === 1 && totals[0].data === definitions.length && definitions.length,
    "Incomplete snapshot schema.");
  return definitions;
}

// Serialize text without any interpolation of active SQL. Preserve embedded NULs,
// newlines and apostrophes, including in multi-line instructions and key bundles.
function literal(value) {
  if (value === null) return "NULL";
  if (Number.isSafeInteger(value)) return String(value);
  check(typeof value === "string", "Unsupported D1 value in snapshot.");
  if (/[\r\n\0]/.test(value)) return `CAST(X'${Buffer.from(value).toString("hex")}' AS TEXT)`;
  return "'" + value.replaceAll("'", "''") + "'";
}

async function snapshot() {
  const schema = schemaOf(await query(union(schemaTerms)));
  const ddl = schema.map(entry => {
    const [kind, sql] = JSON.parse(entry);
    check(kind === "table" || kind === "index", "Unexpected schema object.");
    return sql + ";";
  }).sort((a, b) => Number(!/^CREATE TABLE/i.test(a)) - Number(!/^CREATE TABLE/i.test(b)));
  const tables = new Map();
  const skip = new Set(["audit_log", "rate_limit_buckets", "auth_login_tokens", "auth_sessions"]);
  const db = new DatabaseSync(":memory:", { allowExtension: false });
  try {
    db.enableDefensive(true);
    db.exec("PRAGMA temp_store=MEMORY; PRAGMA trusted_schema=OFF;");
    db.setAuthorizer(allowDump);
    db.exec(ddl.join("\n"));
    db.setAuthorizer(null);
    const identifier = name => {
      check(/^[A-Za-z_][A-Za-z0-9_]*$/.test(name), "Unsupported SQL identifier.");
      return '"' + name + '"';
    };
    for (const { name } of db.prepare("SELECT name FROM sqlite_schema WHERE type='table' AND name NOT GLOB 'sqlite_*'").all()) {
      if (skip.has(name)) continue;
      const fields = db.prepare(`PRAGMA table_info(${identifier(name)})`).all().map(row => identifier(row.name));
      tables.set(name, { fields, seen: 0 });
    }
  } finally {
    db.close();
  }
  const terms = [...schemaTerms];
  for (const [name, { fields }] of tables) {
    terms.push(`SELECT 'count', '${name}', count(*) FROM "${name}"`,
      `SELECT 'row', '${name}', json_array(${fields.join(",")}) FROM "${name}"`);
  }
  const records = await query(union(terms));
  check(JSON.stringify(schemaOf(records)) === JSON.stringify(schema), "Schema changed during snapshot. Retry.");
  const lines = ["PRAGMA defer_foreign_keys=TRUE;", ...ddl];
  for (const { kind, src, data } of records) {
    if (kind === "schema" || kind === "total") continue;
    const table = tables.get(src);
    check(table, "Unknown snapshot table.");
    if (kind === "count") {
      check(table.count === undefined && Number.isSafeInteger(data), "Invalid snapshot count.");
      table.count = data;
      continue;
    }
    const row = JSON.parse(data);
    check(kind === "row" && Array.isArray(row) && row.length === table.fields.length,
      "Snapshot row does not match schema.");
    lines.push(`INSERT INTO "${src}" (${table.fields.join(",")}) VALUES(${row.map(literal).join(",")});`);
    table.seen++;
  }
  for (const { seen, count } of tables.values()) check(seen === count, "Incomplete snapshot data.");
  return Buffer.from(lines.join("\n"));
}

// Only the statements used in a D1 SQL dump. No attachments, extensions,
// triggers, virtual tables, file pragmas, user-defined functions or transactions.
function allowDump(action, name, arg) {
  const allowed = [
    sqlite.SQLITE_CREATE_TABLE, sqlite.SQLITE_CREATE_INDEX, sqlite.SQLITE_INSERT,
    sqlite.SQLITE_READ, sqlite.SQLITE_REINDEX, sqlite.SQLITE_ANALYZE,
  ].includes(action) ||
    (action === sqlite.SQLITE_UPDATE && name === "sqlite_master") ||
    (action === sqlite.SQLITE_DELETE && name === "sqlite_sequence") ||
    (action === sqlite.SQLITE_PRAGMA && name === "defer_foreign_keys") ||
    // Newer SQLite versions also authorize D1's migration timestamp default
    // while preparing CREATE TABLE. Keep other functions disabled.
    (action === sqlite.SQLITE_FUNCTION &&
      ["replace", "char", "current_timestamp"].includes(arg?.toLowerCase()));
  return allowed ? sqlite.SQLITE_OK : sqlite.SQLITE_DENY;
}

export function inspectDump(bytes, keys) {
  check(bytes.length && bytes.length <= maxBytes && !bytes.includes(0), "Invalid SQL size or encoding.");
  const db = new DatabaseSync(":memory:", { allowExtension: false });
  try {
    db.enableDefensive(true);
    // D1 emits child rows before some parent CREATE statements. Verify all
    // references explicitly once all tables exist, before completing the import.
    db.exec("PRAGMA temp_store=MEMORY; PRAGMA trusted_schema=OFF; PRAGMA foreign_keys=OFF; BEGIN;");
    db.setAuthorizer(allowDump);
    db.exec(utf8.decode(bytes));
    db.setAuthorizer(null);
    check(!db.prepare("PRAGMA foreign_key_check").get(), "Broken references in backup.");
    db.exec("COMMIT; PRAGMA foreign_keys=ON; PRAGMA query_only=ON;");
    check(db.prepare("PRAGMA integrity_check").get()?.integrity_check === "ok", "SQLite integrity check failed.");

    const tables = new Set(db.prepare("SELECT name FROM sqlite_schema WHERE type='table'").all().map(row => row.name));
    for (const required of ["organizations", "organization_memberships", "users", "agents", "agent_keys",
      "steward_keys", "auth_login_tokens", "auth_sessions", "audit_log"]) {
      check(tables.has(required), "Missing core tables in backup.");
    }
    const counts = { legacy: 0, v2: 0 };
    for (const { table, field, keys: names } of vaultColumns) {
      // Table and column names are constants from the deployed vault format.
      const rows = db.prepare(`SELECT ${names.join(",")}, ${field} FROM ${table} WHERE ${field} IS NOT NULL`);
      for (const row of rows.iterate()) {
        const payload = row[field];
        counts[payload.startsWith("v2.") ? "v2" : "legacy"]++;
        if (keys) {
          const context = [table, field, ...names.map(name => row[name] ?? "")];
          openVaultValue(payload, context, keys);
        }
      }
    }
    check(counts.legacy + counts.v2 > 0, "Empty vault. Cannot prove recoverability.");
    return counts;
  } finally {
    db.close();
  }
}

export async function run([command, first, path, ...options]) {
  const usage = "Invalid recovery arguments. See RECOVERY.md.";
  check(first && path, usage);
  if (command === "verify") {
    check(options.length === 2 || options.length === 4, usage);
    // Historical X25519 archives must remain recoverable.
    const decrypt = file => runAge("age", ["-d", "-i", resolve(first), resolve(file)]);
    const keys = {};
    for (let i = 0; i < options.length; i += 2) {
      const flag = options[i];
      check(flag === "--legacy" || flag === "--v2", usage);
      const version = flag.slice(2);
      check(!keys[version], usage);
      keys[version] = parseKey(decrypt(options[i + 1]));
    }
    const counts = inspectDump(decrypt(path), keys);
    console.log("Restored in memory and authenticated vault fields", counts);
    return;
  }

  check(["backup", "escrow", "snapshot"].includes(command), usage);
  const dir = realpathSync(dirname(path));
  const target = join(dir, basename(path));
  check(dir !== root && !dir.startsWith(root + sep) && target.endsWith(".age") && !existsSync(target),
    "Choose a new .age file outside the repository.");
  check(/^age1pq1[a-z0-9]+$/.test(first), "Expected a native post-quantum age recipient (age1pq1…).");
  const encrypt = data => {
    const ciphertext = runAge("age", ["-e", "-r", first], data);
    requirePostQuantum(ciphertext);
    return ciphertext;
  };
  if (command === "escrow") {
    check(!process.stdin.isTTY && options.length === 0, "Pipe a single vault key to escrow.");
    publish(target, encrypt(Buffer.from(parseKey(readFileSync(0)))));
    return;
  }

  if (command === "snapshot") check(options.length === 0, usage);
  else check(options.length === 1 && options[0] === "--allow-d1-maintenance",
    "D1 export may interrupt queries. Read RECOVERY.md first.");
  encrypt(Buffer.alloc(0)); // Check age and the recipient before requesting an export.
  const bytes = command === "snapshot" ? await snapshot() : await download();
  const counts = inspectDump(bytes);
  publish(target, encrypt(bytes));
  console.log("Restored SQL in memory. Run verify to authenticate vault fields", counts);
}

if (import.meta.main) {
  run(process.argv.slice(2)).catch(error => {
    console.error(error instanceof RecoveryError ? error.message :
      "Recovery failed. Check dependencies, files, SQL integrity, vault format and supplied keys.");
    process.exitCode = 1;
  });
}
