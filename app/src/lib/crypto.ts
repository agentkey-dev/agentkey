import { getVaultKeys } from "@/lib/env";
import { openVaultValue, sealLegacyValue, sealVaultValue } from "@/lib/vault-format";

export function toolContext(kind: "credential" | "totp", organizationId: string, toolId: string, agentId?: string) {
  const field = kind === "credential" ? "credential_encrypted" : "totp_secret_encrypted";
  return agentId === undefined
    ? ["tools", field, organizationId, toolId]
    : ["access_grants", field, organizationId, toolId, agentId];
}

export function passkeyContext(organizationId: string, toolId: string, agentId: string | null, rpId: string, credentialId: string) {
  return ["tool_passkeys", "private_key_encrypted", organizationId, toolId, agentId ?? "", rpId, credentialId];
}

export function webhookContext(service: "slack" | "discord", organizationId: string) {
  return ["organization_notification_settings", service + "_webhook_encrypted", organizationId];
}

export function encryptSecret(plaintext: string, context: readonly string[] = []) {
  const keys = getVaultKeys();
  if (keys.v2) return sealVaultValue(plaintext, context, keys.v2);
  if (!keys.legacy) throw new Error("Missing vault encryption key.");
  return sealLegacyValue(plaintext, keys.legacy);
}

export function decryptSecret(payload: string, context: readonly string[] = []) {
  return openVaultValue(payload, context, getVaultKeys());
}
