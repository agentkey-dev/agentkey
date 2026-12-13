// Shared by the Worker and the standalone offline recovery tool. No app imports.
import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from "node:crypto";
import { Buffer } from "node:buffer";

export const vaultColumns = [
  { table: "tools", field: "credential_encrypted", keys: ["organization_id", "id"] },
  { table: "tools", field: "totp_secret_encrypted", keys: ["organization_id", "id"] },
  { table: "access_grants", field: "credential_encrypted", keys: ["organization_id", "tool_id", "agent_id"] },
  { table: "access_grants", field: "totp_secret_encrypted", keys: ["organization_id", "tool_id", "agent_id"] },
  { table: "tool_passkeys", field: "private_key_encrypted", keys: ["organization_id", "tool_id", "agent_id", "rp_id", "credential_id"] },
  { table: "organization_notification_settings", field: "slack_webhook_encrypted", keys: ["organization_id"] },
  { table: "organization_notification_settings", field: "discord_webhook_encrypted", keys: ["organization_id"] },
] as const;

export type VaultKeys = { legacy?: string; v2?: string };

function keyBytes(raw?: string, legacy = false) {
  if (raw) {
    const key = Buffer.from(raw, "base64");
    if (key.length === 32 && (legacy || key.toString("base64") === raw)) return key;
    if (legacy && Buffer.byteLength(raw) === 32) return Buffer.from(raw);
  }
  throw new Error("Missing or invalid vault key.");
}

function derive(raw: string | undefined, context: readonly string[]) {
  const [table, field, org] = context;
  const column = vaultColumns.find(c => c.table === table && c.field === field);
  if (!column || column.keys.length !== context.length - 2 ||
      column.keys.some((k, i) => typeof context[i + 2] !== "string" ||
        (!context[i + 2] && !(table === "tool_passkeys" && k === "agent_id")))) {
    throw new Error("Invalid vault record context.");
  }
  const key = Buffer.from(hkdfSync("sha256", keyBytes(raw), "agentkey:v2",
    JSON.stringify([org, table, field]), 32));
  const aad = Buffer.from(JSON.stringify(["agentkey:v2", ...context]));
  return { key, aad };
}

function seal(plaintext: string, key: Buffer, aad?: Buffer) {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv, { authTagLength: 16 });
  if (aad) cipher.setAAD(aad);
  const encrypted = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), encrypted]).toString("base64url");
}

export function sealVaultValue(plaintext: string, context: readonly string[], rawV2: string) {
  const { key, aad } = derive(rawV2, context);
  return "v2." + seal(plaintext, key, aad);
}

// Compatibility for installations still running the original single-key format.
export function sealLegacyValue(plaintext: string, rawLegacy: string) {
  return seal(plaintext, keyBytes(rawLegacy, true));
}

export function openVaultValue(payload: string, context: readonly string[], keys: VaultKeys) {
  const v2 = payload.startsWith("v2.");
  const encoded = v2 ? payload.slice(3) : payload;
  const buffer = Buffer.from(encoded, "base64url");
  if (buffer.length < 28 || buffer.toString("base64url") !== encoded) {
    throw new Error("Invalid encrypted credential payload.");
  }
  const { key, aad } = v2 ? derive(keys.v2, context)
    : { key: keyBytes(keys.legacy, true), aad: undefined };
  const decipher = createDecipheriv("aes-256-gcm", key, buffer.subarray(0, 12), { authTagLength: 16 });
  if (aad) decipher.setAAD(aad);
  decipher.setAuthTag(buffer.subarray(12, 28));
  return Buffer.concat([decipher.update(buffer.subarray(28)), decipher.final()]).toString("utf8");
}
