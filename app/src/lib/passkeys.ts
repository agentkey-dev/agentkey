import {
  createHash,
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  randomBytes,
  sign as cryptoSign,
} from "node:crypto";

import { AppError } from "@/lib/http";

export type CdpWebAuthnCredential = {
  credentialId: string;
  isResidentCredential: boolean;
  rpId: string;
  privateKey: string;
  userHandle: string;
  signCount: number;
  backupEligibility: boolean;
  backupState: boolean;
  userName?: string;
  userDisplayName?: string;
};

export type NormalizedPasskeyRecordInput = {
  label: string;
  rpId: string;
  credentialId: string;
  userHandle: string;
  userName: string | null;
  userDisplayName: string | null;
  algorithm: -7 | -8 | -257;
  publicKeyFingerprint: string;
  privateKeyBase64: string;
  isResidentCredential: boolean;
  backupEligibility: boolean;
  backupState: boolean;
  signCount: number;
};

export type PasskeySummary = {
  id: string;
  label: string;
  rp_id: string;
  credential_id: string;
  credential_id_url: string;
  algorithm: number;
  public_key_fingerprint: string;
  user_handle: string;
  user_name: string | null;
  user_display_name: string | null;
  sign_count: number;
  is_resident_credential: boolean;
  backup_eligibility: boolean;
  backup_state: boolean;
  agent_id: string | null;
  enrolled_by_actor_type: string;
  enrolled_by_actor_label: string;
  last_used_at: string | null;
  created_at: string;
  updated_at: string;
};

export type VendedPasskey = {
  id: string;
  label: string;
  rp_id: string;
  credential_id: string;
  credential_id_url: string;
  algorithm: number;
  public_key_fingerprint: string;
  user_handle: string;
  user_name: string | null;
  user_display_name: string | null;
  sign_count: number;
  is_resident_credential: boolean;
  backup_eligibility: boolean;
  backup_state: boolean;
  last_used_at: string | null;
  created_at: string;
  cdp_credential: CdpWebAuthnCredential;
};

const HOSTNAME_LABEL_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const BASE64_OR_URL_RE = /^[A-Za-z0-9+/_-]+={0,2}$/;

export function normalizeBase64Binary(
  raw: string | undefined | null,
  fieldLabel: string,
  options?: { allowEmpty?: boolean; minBytes?: number; maxBytes?: number },
): { buffer: Buffer; base64: string; base64url: string } {
  const trimmed = (raw ?? "").trim();

  if (!trimmed) {
    if (options?.allowEmpty) {
      return { buffer: Buffer.alloc(0), base64: "", base64url: "" };
    }
    throw new AppError(`${fieldLabel} cannot be empty.`, 400);
  }

  if (!BASE64_OR_URL_RE.test(trimmed)) {
    throw new AppError(
      `${fieldLabel} must be valid base64 or base64url data.`,
      400,
    );
  }

  const standard = trimmed.replace(/-/g, "+").replace(/_/g, "/");
  const padLen = (4 - (standard.length % 4)) % 4;
  const padded = standard + "=".repeat(padLen);
  const buffer = Buffer.from(padded, "base64");

  if (buffer.byteLength === 0 && !options?.allowEmpty) {
    throw new AppError(`${fieldLabel} decoded to 0 bytes.`, 400);
  }

  if (options?.minBytes !== undefined && buffer.byteLength < options.minBytes) {
    throw new AppError(
      `${fieldLabel} must be at least ${options.minBytes} bytes.`,
      400,
    );
  }

  if (options?.maxBytes !== undefined && buffer.byteLength > options.maxBytes) {
    throw new AppError(
      `${fieldLabel} exceeds maximum size of ${options.maxBytes} bytes.`,
      400,
    );
  }

  return {
    buffer,
    base64: buffer.toString("base64"),
    base64url: buffer.toString("base64url"),
  };
}

export function normalizeRpId(rawRpId: string): string {
  const cleaned = rawRpId.trim().toLowerCase().replace(/\.$/, "");

  if (!cleaned || cleaned.length > 253) {
    throw new AppError("rpId must be a valid domain or localhost.", 400);
  }

  if (cleaned === "localhost") {
    return "localhost";
  }

  if (
    cleaned.includes("://") ||
    cleaned.includes("/") ||
    cleaned.includes(":") ||
    !cleaned.includes(".")
  ) {
    throw new AppError(
      "rpId must be a bare domain name (for example 'reddit.com'), without scheme, port, or path.",
      400,
    );
  }

  const labels = cleaned.split(".");
  if (
    labels.length < 2 ||
    labels.some((label) => !HOSTNAME_LABEL_RE.test(label)) ||
    /^\d+$/.test(labels[labels.length - 1] ?? "")
  ) {
    throw new AppError("rpId must be a valid domain name.", 400);
  }

  return cleaned;
}

export function isDomainAlignedWithRpId(host: string, rpId: string): boolean {
  const cleanHost = host.trim().toLowerCase().replace(/\.$/, "");
  if (cleanHost === rpId) {
    return true;
  }
  return cleanHost.endsWith(`.${rpId}`) || rpId.endsWith(`.${cleanHost}`);
}

export function assertRpIdMatchesToolUrl(
  rpId: string,
  toolUrl?: string | null,
) {
  if (!toolUrl || rpId === "localhost") {
    return;
  }

  let parsedUrl: URL;
  try {
    parsedUrl = new URL(toolUrl);
  } catch {
    return;
  }

  const toolHost = parsedUrl.hostname.toLowerCase();
  if (!toolHost || toolHost === "localhost") {
    return;
  }

  if (!isDomainAlignedWithRpId(toolHost, rpId)) {
    throw new AppError(
      `Passkey rpId '${rpId}' does not match configured tool domain '${toolHost}'.`,
      400,
      "Enroll the passkey on the tool that owns this domain, or update the tool URL if the service uses a separate login domain.",
    );
  }
}

export function assertOriginMatchesRpId(origin: string, rpId: string): string {
  let parsed: URL;
  try {
    parsed = new URL(origin);
  } catch {
    throw new AppError("origin must be a valid URL origin.", 400);
  }

  const canonicalOrigin = parsed.origin;
  const host = parsed.hostname.toLowerCase();

  if (rpId === "localhost") {
    if (
      host !== "localhost" ||
      (parsed.protocol !== "http:" && parsed.protocol !== "https:")
    ) {
      throw new AppError(
        "localhost passkeys can only assert on http://localhost or https://localhost origins.",
        400,
      );
    }
    return canonicalOrigin;
  }

  if (parsed.protocol !== "https:") {
    throw new AppError("WebAuthn origins must use https://.", 400);
  }

  if (host !== rpId && !host.endsWith(`.${rpId}`)) {
    throw new AppError(
      `Origin '${canonicalOrigin}' is not permitted for rpId '${rpId}'.`,
      400,
    );
  }

  return canonicalOrigin;
}

export function parseAndValidatePasskeyPrivateKey(rawPrivateKey: string): {
  privateKeyBase64: string;
  publicKeySpkiBase64: string;
  publicKeyFingerprint: string;
  algorithm: -7 | -8 | -257;
} {
  const trimmed = rawPrivateKey.trim();
  if (!trimmed) {
    throw new AppError("Passkey privateKey cannot be empty.", 400);
  }

  let keyObject;
  try {
    if (trimmed.startsWith("-----BEGIN ")) {
      keyObject = createPrivateKey({ key: trimmed, format: "pem" });
    } else {
      const { buffer } = normalizeBase64Binary(trimmed, "privateKey", {
        minBytes: 32,
        maxBytes: 4096,
      });
      keyObject = createPrivateKey({
        key: buffer,
        format: "der",
        type: "pkcs8",
      });
    }
  } catch (error) {
    if (error instanceof AppError) {
      throw error;
    }
    throw new AppError(
      "Invalid passkey privateKey. Supply a PKCS#8 DER base64 string (from Chrome CDP WebAuthn) or PKCS#8 PEM.",
      400,
    );
  }

  let algorithm: -7 | -8 | -257;
  if (keyObject.asymmetricKeyType === "ec") {
    const curve = keyObject.asymmetricKeyDetails?.namedCurve;
    if (curve !== "prime256v1" && curve !== "P-256") {
      throw new AppError(
        `Unsupported EC curve '${curve ?? "unknown"}'. WebAuthn ES256 requires P-256 (prime256v1).`,
        400,
      );
    }
    algorithm = -7;
  } else if (keyObject.asymmetricKeyType === "ed25519") {
    algorithm = -8;
  } else if (keyObject.asymmetricKeyType === "rsa") {
    algorithm = -257;
  } else {
    throw new AppError(
      `Unsupported passkey key type '${keyObject.asymmetricKeyType ?? "unknown"}'. Supported algorithms: ES256 (P-256), EdDSA (Ed25519), RS256.`,
      400,
    );
  }

  const pkcs8Der = keyObject.export({
    format: "der",
    type: "pkcs8",
  }) as Buffer;
  const spkiDer = createPublicKey(keyObject).export({
    format: "der",
    type: "spki",
  }) as Buffer;
  const publicKeyFingerprint = createHash("sha256")
    .update(spkiDer)
    .digest("hex");

  return {
    privateKeyBase64: pkcs8Der.toString("base64"),
    publicKeySpkiBase64: spkiDer.toString("base64"),
    publicKeyFingerprint,
    algorithm,
  };
}

export function generateSoftwarePasskeyMaterial(): {
  credentialIdBase64: string;
  privateKeyBase64: string;
  publicKeySpkiBase64: string;
  publicKeyFingerprint: string;
  algorithm: -7;
} {
  const { privateKey, publicKey } = generateKeyPairSync("ec", {
    namedCurve: "prime256v1",
  });
  const pkcs8Der = privateKey.export({
    format: "der",
    type: "pkcs8",
  }) as Buffer;
  const spkiDer = publicKey.export({
    format: "der",
    type: "spki",
  }) as Buffer;

  return {
    credentialIdBase64: randomBytes(32).toString("base64"),
    privateKeyBase64: pkcs8Der.toString("base64"),
    publicKeySpkiBase64: spkiDer.toString("base64"),
    publicKeyFingerprint: createHash("sha256").update(spkiDer).digest("hex"),
    algorithm: -7,
  };
}

export type RawPasskeyEnrollPayload = {
  label?: string;
  generate?: boolean;
  rpId?: string;
  credentialId?: string;
  privateKey?: string;
  userHandle?: string;
  userName?: string | null;
  userDisplayName?: string | null;
  signCount?: number;
  isResidentCredential?: boolean;
  isResidentKey?: boolean;
  backupEligibility?: boolean;
  backupState?: boolean;
  cdpCredential?: {
    credentialId: string;
    rpId: string;
    privateKey: string;
    userHandle?: string;
    userName?: string | null;
    userDisplayName?: string | null;
    signCount?: number;
    isResidentCredential?: boolean;
    isResidentKey?: boolean;
    backupEligibility?: boolean;
    backupState?: boolean;
  };
};

export function normalizePasskeyEnrollInput(
  input: RawPasskeyEnrollPayload,
): NormalizedPasskeyRecordInput {
  const src = input.cdpCredential ?? input;
  const rpId = normalizeRpId(src.rpId ?? "");
  const label = (input.label ?? "").trim().slice(0, 120) || "AgentKey";

  let credentialIdBase64: string;
  let privateKeyBase64: string;
  let publicKeyFingerprint: string;
  let algorithm: -7 | -8 | -257;

  if (input.generate && !src.privateKey) {
    const generated = generateSoftwarePasskeyMaterial();
    credentialIdBase64 = src.credentialId
      ? normalizeBase64Binary(src.credentialId, "credentialId", {
          minBytes: 16,
          maxBytes: 1024,
        }).base64
      : generated.credentialIdBase64;
    privateKeyBase64 = generated.privateKeyBase64;
    publicKeyFingerprint = generated.publicKeyFingerprint;
    algorithm = generated.algorithm;
  } else {
    credentialIdBase64 = normalizeBase64Binary(
      src.credentialId,
      "credentialId",
      { minBytes: 8, maxBytes: 1024 },
    ).base64;
    const parsedKey = parseAndValidatePasskeyPrivateKey(src.privateKey ?? "");
    privateKeyBase64 = parsedKey.privateKeyBase64;
    publicKeyFingerprint = parsedKey.publicKeyFingerprint;
    algorithm = parsedKey.algorithm;
  }

  const isResident =
    src.isResidentCredential ?? src.isResidentKey ?? true;
  const userHandle =
    src.userHandle !== undefined && src.userHandle !== ""
      ? normalizeBase64Binary(src.userHandle, "userHandle", {
          allowEmpty: true,
          maxBytes: 64,
        }).base64
      : isResident && input.generate
        ? randomBytes(16).toString("base64")
        : "";

  const rawSignCount = src.signCount ?? 0;
  if (
    !Number.isInteger(rawSignCount) ||
    rawSignCount < 0 ||
    rawSignCount > 0x7fffffff
  ) {
    throw new AppError("signCount must be a non-negative 32-bit integer.", 400);
  }

  const userName = src.userName?.trim()
    ? src.userName.trim().slice(0, 160)
    : null;
  const userDisplayName = src.userDisplayName?.trim()
    ? src.userDisplayName.trim().slice(0, 160)
    : null;

  return {
    label,
    rpId,
    credentialId: credentialIdBase64,
    userHandle,
    userName,
    userDisplayName,
    algorithm,
    publicKeyFingerprint,
    privateKeyBase64,
    isResidentCredential: Boolean(isResident),
    backupEligibility: src.backupEligibility ?? true,
    backupState: src.backupState ?? true,
    signCount: rawSignCount,
  };
}

type PasskeyRowLike = {
  id: string;
  label: string;
  rpId: string;
  credentialId: string;
  userHandle: string;
  userName: string | null;
  userDisplayName: string | null;
  algorithm: number;
  publicKeyFingerprint: string;
  isResidentCredential: boolean;
  backupEligibility: boolean;
  backupState: boolean;
  signCount: number;
  agentId: string | null;
  enrolledByActorType: string;
  enrolledByActorLabel: string;
  lastUsedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
};

export function toPasskeySummary(row: PasskeyRowLike): PasskeySummary {
  const credentialIdUrl = Buffer.from(row.credentialId, "base64").toString(
    "base64url",
  );
  return {
    id: row.id,
    label: row.label,
    rp_id: row.rpId,
    credential_id: row.credentialId,
    credential_id_url: credentialIdUrl,
    algorithm: row.algorithm,
    public_key_fingerprint: row.publicKeyFingerprint,
    user_handle: row.userHandle,
    user_name: row.userName ?? null,
    user_display_name: row.userDisplayName ?? null,
    sign_count: row.signCount,
    is_resident_credential: Boolean(row.isResidentCredential),
    backup_eligibility: Boolean(row.backupEligibility),
    backup_state: Boolean(row.backupState),
    agent_id: row.agentId ?? null,
    enrolled_by_actor_type: row.enrolledByActorType,
    enrolled_by_actor_label: row.enrolledByActorLabel,
    last_used_at: row.lastUsedAt ? row.lastUsedAt.toISOString() : null,
    created_at: row.createdAt.toISOString(),
    updated_at: row.updatedAt.toISOString(),
  };
}

export function toVendedPasskey(
  row: PasskeyRowLike,
  decryptedPrivateKeyBase64: string,
): VendedPasskey {
  const credentialIdUrl = Buffer.from(row.credentialId, "base64").toString(
    "base64url",
  );
  return {
    id: row.id,
    label: row.label,
    rp_id: row.rpId,
    credential_id: row.credentialId,
    credential_id_url: credentialIdUrl,
    algorithm: row.algorithm,
    public_key_fingerprint: row.publicKeyFingerprint,
    user_handle: row.userHandle,
    user_name: row.userName ?? null,
    user_display_name: row.userDisplayName ?? null,
    sign_count: row.signCount,
    is_resident_credential: Boolean(row.isResidentCredential),
    backup_eligibility: Boolean(row.backupEligibility),
    backup_state: Boolean(row.backupState),
    last_used_at: row.lastUsedAt ? row.lastUsedAt.toISOString() : null,
    created_at: row.createdAt.toISOString(),
    cdp_credential: {
      credentialId: row.credentialId,
      isResidentCredential: Boolean(row.isResidentCredential),
      rpId: row.rpId,
      privateKey: decryptedPrivateKeyBase64,
      userHandle: row.userHandle,
      signCount: row.signCount,
      backupEligibility: Boolean(row.backupEligibility),
      backupState: Boolean(row.backupState),
      ...(row.userName ? { userName: row.userName } : {}),
      ...(row.userDisplayName ? { userDisplayName: row.userDisplayName } : {}),
    },
  };
}

export function signWebAuthnAssertion(input: {
  rpId: string;
  origin: string;
  challenge: string;
  signCount: number;
  privateKeyBase64: string;
  algorithm: number;
  credentialIdBase64: string;
  userHandleBase64: string;
  backupEligibility: boolean;
  backupState: boolean;
  userVerification?: "required" | "preferred" | "discouraged";
}) {
  const canonicalOrigin = assertOriginMatchesRpId(input.origin, input.rpId);
  const challengeBytes = normalizeBase64Binary(input.challenge, "challenge", {
    minBytes: 8,
    maxBytes: 256,
  });

  const clientDataObj = {
    type: "webauthn.get",
    challenge: challengeBytes.base64url,
    origin: canonicalOrigin,
    crossOrigin: false,
  };
  const clientDataBuffer = Buffer.from(JSON.stringify(clientDataObj), "utf8");
  const clientDataHash = createHash("sha256").update(clientDataBuffer).digest();

  const rpIdHash = createHash("sha256").update(input.rpId, "utf8").digest();
  let flags = 0x01; // UP (User Present)
  if (input.userVerification !== "discouraged") {
    flags |= 0x04; // UV (User Verified)
  }
  if (input.backupEligibility) {
    flags |= 0x08; // BE (Backup Eligible)
  }
  if (input.backupState && input.backupEligibility) {
    flags |= 0x10; // BS (Backup State)
  }

  const counterBuffer = Buffer.alloc(4);
  counterBuffer.writeUInt32BE(input.signCount >>> 0, 0);
  const authenticatorData = Buffer.concat([
    rpIdHash,
    Buffer.from([flags]),
    counterBuffer,
  ]);

  const signedPayload = Buffer.concat([authenticatorData, clientDataHash]);
  const keyObject = createPrivateKey({
    key: Buffer.from(input.privateKeyBase64, "base64"),
    format: "der",
    type: "pkcs8",
  });

  const signature =
    input.algorithm === -8
      ? cryptoSign(null, signedPayload, keyObject)
      : cryptoSign("sha256", signedPayload, keyObject);

  const credentialIdBuffer = Buffer.from(input.credentialIdBase64, "base64");
  const credentialIdUrl = credentialIdBuffer.toString("base64url");
  const userHandleUrl = input.userHandleBase64
    ? Buffer.from(input.userHandleBase64, "base64").toString("base64url")
    : null;

  return {
    id: credentialIdUrl,
    raw_id: credentialIdUrl,
    type: "public-key" as const,
    rp_id: input.rpId,
    sign_count: input.signCount,
    authenticator_attachment: "platform" as const,
    response: {
      client_data_json: clientDataBuffer.toString("base64url"),
      authenticator_data: authenticatorData.toString("base64url"),
      signature: signature.toString("base64url"),
      user_handle: userHandleUrl,
    },
  };
}
