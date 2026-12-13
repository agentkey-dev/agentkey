// Operator-only rotation. Never put keys in command arguments, output, or D1.
// Node 24, no package dependencies. See app/CLOUDFLARE_RUNBOOK.md.
import { readFileSync } from "node:fs";
import { openVaultValue, sealVaultValue, vaultColumns } from "../app/src/lib/vault-format.ts";

async function query(sql, params = []) {
  const { account_id, d1_databases } = JSON.parse(readFileSync(new URL("../app/wrangler.jsonc", import.meta.url)));
  const id = d1_databases.find(entry => entry.binding === "DB").database_id;
  if (!process.env.CLOUDFLARE_API_TOKEN || !/^[a-f0-9]{32}$/.test(account_id) || !/^[a-f0-9-]{36}$/.test(id)) throw Error();
  const response = await fetch(`https://api.cloudflare.com/client/v4/accounts/${account_id}/d1/database/${id}/query`, {
    method: "POST", redirect: "error", signal: AbortSignal.timeout(30000),
    headers: { authorization: `Bearer ${process.env.CLOUDFLARE_API_TOKEN}`, "content-type": "application/json" },
    body: JSON.stringify({sql, params}),
  });
  if (!response.ok) throw Error();
  const {success, result} = await response.json();
  if (!success || result.length !== 1 || !result[0].success) throw Error();
  return result[0];
}

export async function inspectVault(execute, keys) {
  const pending = [];
  let checked = 0;
  for (const {table, field, keys: names} of vaultColumns) {
    const {results} = await execute(
      `SELECT ${names.join(",")}, ${field}, count(*) OVER () AS total FROM ${table} WHERE ${field} IS NOT NULL`);
    if (results.length && results[0].total !== results.length) throw Error();
    for (const row of results) {
      const match = names.map(name => row[name]);
      const context = [table, field, ...match.map(value => value ?? "")];
      const current = row[field];
      const plaintext = openVaultValue(current, context, keys);
      if (!current.startsWith("v2.")) {
        const next = sealVaultValue(plaintext, context, keys.v2);
        if (openVaultValue(next, context, {v2: keys.v2}) !== plaintext) throw Error();
        // Compare both identity and ciphertext. Never replace a concurrent edit,
        // reinsert deleted data or modify grant/access/rotation timestamps.
        pending.push({
          sql: `UPDATE ${table} SET ${field} = ? WHERE ${names.map(name => name + " IS ?").join(" AND ")} AND ${field} = ?`,
          params: [next, ...match, current],
        });
      }
      checked++;
    }
  }
  if (!checked) throw Error();
  return {checked, pending};
}

export async function rotate(execute, keys, apply) {
  const {checked, pending} = await inspectVault(execute, keys);
  if (!apply) return {checked, pending: pending.length};
  for (const {sql, params} of pending) {
    const {meta} = await execute(sql, params);
    if (meta.changes !== 1) throw Error();
  }
  const done = await inspectVault(execute, {v2: keys.v2});
  if (done.pending.length || done.checked !== checked) throw Error();
  return {checked, rotated: pending.length, pending: 0};
}

if (import.meta.main) {
  try {
    const mode = process.argv[2];
    if (process.stdin.isTTY || !["check", "apply-mixed", "check-v2"].includes(mode)) throw Error();
    const keys = JSON.parse(readFileSync(0, "utf8"));
    if (!keys.v2 || (mode !== "check-v2" && !keys.legacy) || keys.legacy === keys.v2) throw Error();
    if (mode === "check-v2") delete keys.legacy;
    console.log(await rotate(query, keys, mode === "apply-mixed"));
  } catch {
    console.error("Rotation check failed. Keep mixed reads and both keys, inspect configuration and recheck.");
    process.exitCode = 1;
  }
}
