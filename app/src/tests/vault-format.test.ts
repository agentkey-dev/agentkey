import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { decryptSecret, encryptSecret, toolContext, passkeyContext, webhookContext } from "@/lib/crypto";
import { openVaultValue, sealLegacyValue, sealVaultValue, vaultColumns } from "@/lib/vault-format";

const v2 = randomBytes(32).toString("base64");
const legacy = randomBytes(32).toString("base64");
const contexts = [
  toolContext("credential", "org", "tool"),
  toolContext("totp", "org", "tool"),
  toolContext("credential", "org", "tool", "agent"),
  toolContext("totp", "org", "tool", "agent"),
  passkeyContext("org", "tool", "agent", "example.org", "cred"),
  webhookContext("slack", "org"),
  webhookContext("discord", "org"),
];

test("all database contexts agree with offline recovery and authenticate every identifier", () => {
  const values: Record<string, string> = { organization_id: "org", id: "tool", tool_id: "tool",
    agent_id: "agent", rp_id: "example.org", credential_id: "cred" };
  assert.deepEqual(vaultColumns.map(c => [c.table, c.field, ...c.keys.map(k => values[k])]), contexts);
  for (const ctx of [...contexts, passkeyContext("org", "tool", null, "example.org", "cred")]) {
    const plaintext = "synthetic\n🌍";
    const payload = sealVaultValue(plaintext, ctx, v2);
    assert.ok(payload.startsWith("v2."));
    assert.notEqual(payload, sealVaultValue(plaintext, ctx, v2));
    assert.equal(openVaultValue(payload, ctx, {v2}), plaintext);
    for (let i = 0; i < ctx.length; i++) {
      const altered = ctx.map((v, j) => i === j ? v + "other" : v);
      assert.throws(() => openVaultValue(payload, altered, {v2, legacy}));
    }
    for (const other of contexts) {
      if (ctx !== other) assert.throws(() => openVaultValue(payload, other, {v2, legacy}));
    }
    assert.throws(() => openVaultValue(payload, ctx, {v2: legacy}));
    assert.throws(() => openVaultValue(payload.slice(3), ctx, {legacy: v2}));
    for (const i of [0, 12, 28]) {
      const bytes = Buffer.from(payload.slice(3), "base64url");
      bytes[i] ^= 1;
      assert.throws(() => openVaultValue("v2." + bytes.toString("base64url"), ctx, {v2}));
    }
  }
});

test("rollout supports mixed reads, writes v2 and fails closed on downgrade or missing keys", () => {
  const ctx = contexts[0];
  const old = sealLegacyValue("synthetic", legacy);
  const env: Record<string, string | undefined> = process.env;
  env.ENCRYPTION_KEY = legacy;
  env.VAULT_MODE = "mixed";
  try {
    delete env.ENCRYPTION_KEY_V2;
    assert.throws(() => encryptSecret("synthetic", ctx));
    env.ENCRYPTION_KEY_V2 = v2;
    assert.equal(decryptSecret(old, ctx), "synthetic");
    assert.throws(() => encryptSecret("synthetic"));
    const next = encryptSecret("synthetic", ctx);
    assert.match(next, /^v2\./);
    env.VAULT_MODE = "v2";
    assert.throws(() => decryptSecret(old, ctx));
    delete env.ENCRYPTION_KEY;
    assert.equal(decryptSecret(next, ctx), "synthetic");
    env.ENCRYPTION_KEY_V2 = "invalid";
    assert.throws(() => encryptSecret("synthetic", ctx));
  } finally {
    delete env.ENCRYPTION_KEY;
    delete env.ENCRYPTION_KEY_V2;
    delete env.VAULT_MODE;
  }
});
