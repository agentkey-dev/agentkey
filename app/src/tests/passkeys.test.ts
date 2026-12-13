import assert from "node:assert/strict";
import {
  createHash,
  generateKeyPairSync,
  randomBytes,
  verify as cryptoVerify,
} from "node:crypto";
import test from "node:test";

import { GET as getToolCredentials } from "@/app/api/tools/[toolId]/credentials/route";
import { POST as postPasskeyAssert } from "@/app/api/tools/[toolId]/passkeys/assert/route";
import { POST as postPasskeyCounter } from "@/app/api/tools/[toolId]/passkeys/counter/route";
import {
  GET as getToolPasskeys,
  POST as postToolPasskey,
} from "@/app/api/tools/[toolId]/passkeys/route";
import { generateAgentApiKey, hashAgentApiKey } from "@/lib/agent-keys";
import {
  assertOriginMatchesRpId,
  assertRpIdMatchesToolUrl,
  normalizePasskeyEnrollInput,
  signWebAuthnAssertion,
} from "@/lib/passkeys";
import { getToolHealthStatus } from "@/lib/services/admin";
import { createToolSchema } from "@/lib/validation";

function createPassThroughRateLimitD1() {
  return {
    prepare() {
      return {
        bind(_key: string, now: number, windowMs: number) {
          return {
            first: async () => ({ count: 1, windowStart: now, windowMs }),
          };
        },
      };
    },
  };
}

function makeRuntimeP256Pair() {
  const { privateKey, publicKey } = generateKeyPairSync("ec", {
    namedCurve: "prime256v1",
  });
  return {
    privateKeyBase64: (
      privateKey.export({ format: "der", type: "pkcs8" }) as Buffer
    ).toString("base64"),
    publicKey,
  };
}

test("passkey helpers validate P-256 keys, enforce rpId/origin alignment, and produce verifiable WebAuthn assertions", () => {
  const { privateKeyBase64, publicKey } = makeRuntimeP256Pair();
  const credentialId = randomBytes(32).toString("base64url");
  const userHandle = randomBytes(16).toString("base64url");

  const normalized = normalizePasskeyEnrollInput({
    label: "Synthetic Reddit Passkey",
    cdpCredential: {
      credentialId,
      rpId: "Reddit.COM.",
      privateKey: privateKeyBase64,
      userHandle,
      userName: "synthetic_bot",
      userDisplayName: "Synthetic Bot",
      signCount: 1,
      isResidentCredential: true,
      backupEligibility: true,
      backupState: true,
    },
  });

  assert.equal(normalized.rpId, "reddit.com");
  assert.equal(normalized.algorithm, -7);
  assert.equal(normalized.signCount, 1);
  assert.equal(normalized.publicKeyFingerprint.length, 64);

  // Domain alignment passes for www.reddit.com <-> reddit.com, fails for unrelated domain
  assert.doesNotThrow(() =>
    assertRpIdMatchesToolUrl("reddit.com", "https://www.reddit.com/login"),
  );
  assert.throws(
    () => assertRpIdMatchesToolUrl("evil.example", "https://www.reddit.com/login"),
    /does not match configured tool domain/,
  );
  assert.throws(
    () => assertOriginMatchesRpId("http://www.reddit.com", "reddit.com"),
    /https:\/\//,
  );
  assert.equal(
    assertOriginMatchesRpId("https://www.reddit.com/settings", "reddit.com"),
    "https://www.reddit.com",
  );

  // Sign assertion and verify cryptographic P-256 signature
  const challenge = randomBytes(32).toString("base64url");
  const assertion = signWebAuthnAssertion({
    rpId: normalized.rpId,
    origin: "https://www.reddit.com",
    challenge,
    signCount: 5,
    privateKeyBase64: normalized.privateKeyBase64,
    algorithm: normalized.algorithm,
    credentialIdBase64: normalized.credentialId,
    userHandleBase64: normalized.userHandle,
    backupEligibility: true,
    backupState: true,
    userVerification: "required",
  });

  assert.equal(assertion.sign_count, 5);
  const authData = Buffer.from(assertion.response.authenticator_data, "base64url");
  assert.equal(authData.byteLength, 37);
  assert.equal(authData.readUInt32BE(33), 5);

  const clientDataBuf = Buffer.from(
    assertion.response.client_data_json,
    "base64url",
  );
  const parsedClientData = JSON.parse(clientDataBuf.toString("utf8"));
  assert.equal(parsedClientData.type, "webauthn.get");
  assert.equal(parsedClientData.challenge, challenge);
  assert.equal(parsedClientData.origin, "https://www.reddit.com");

  const signedPayload = Buffer.concat([
    authData,
    createHash("sha256").update(clientDataBuf).digest(),
  ]);
  const signatureBuf = Buffer.from(assertion.response.signature, "base64url");
  assert.equal(
    cryptoVerify("sha256", signedPayload, publicKey, signatureBuf),
    true,
  );
});

test("passkey-only tools allow optional shared credential at creation and transition health once a passkey is enrolled", () => {
  const parsed = createToolSchema.safeParse({
    name: "Synthetic Passkey Service",
    description: "Passkey-only web service",
    url: "https://example.com",
    authType: "passkey",
    credentialMode: "shared",
  });
  assert.equal(parsed.success, true);

  assert.equal(
    getToolHealthStatus({
      authType: "passkey",
      credentialMode: "shared",
      credentialEncrypted: null,
      credentialLastRotatedAt: null,
      credentialExpiresAt: null,
      passkeyCount: 0,
    }),
    "action_needed",
  );
  assert.equal(
    getToolHealthStatus({
      authType: "passkey",
      credentialMode: "shared",
      credentialEncrypted: null,
      credentialLastRotatedAt: null,
      credentialExpiresAt: null,
      passkeyCount: 1,
    }),
    "healthy",
  );
});

test("approved agent autonomously enrolls passkey, fetches CDP bundle via /credentials and /passkeys, syncs monotonic signCount, and signs server-side assertions", async () => {
  const previousDb = globalThis.__toolProvisioningDb;
  const previousRl = globalThis.__toolProvisioningRateLimitD1;
  const previousEncKey = process.env.ENCRYPTION_KEY_V2;
  process.env.ENCRYPTION_KEY_V2 = randomBytes(32).toString("base64");
  globalThis.__toolProvisioningRateLimitD1 =
    createPassThroughRateLimitD1() as never;

  const agentKey = generateAgentApiKey();
  const agentKeyHash = hashAgentApiKey(agentKey);
  const orgId = "00000000-0000-4000-8000-000000000101";
  const agentId = "00000000-0000-4000-8000-000000000202";
  const toolId = "00000000-0000-4000-8000-000000000303";

  const toolRow = {
    id: toolId,
    organizationId: orgId,
    configKey: "reddit-synthetic",
    name: "Reddit Synthetic",
    description: "Passkey site",
    url: "https://www.reddit.com/login",
    authType: "passkey" as const,
    rotationPolicy: "non_expiring" as const,
    authMetadata: { secondFactor: "passkey" as const },
    credentialMode: "shared" as const,
    credentialEncrypted: null,
    totpSecretEncrypted: null,
    credentialLastRotatedAt: null,
    credentialExpiresAt: null,
    instructions: "Use passkey login.",
    currentInstructionVersionId: "00000000-0000-4000-8000-000000000404",
  };
  const grantRow = {
    id: "00000000-0000-4000-8000-000000000505",
    organizationId: orgId,
    agentId,
    toolId,
    status: "approved" as const,
    credentialEncrypted: null,
    totpSecretEncrypted: null,
  };
  const passkeyStore: Array<Record<string, unknown>> = [];
  const auditRows: Array<Record<string, unknown>> = [];

  const mockDb = {
    query: {
      agents: {
        findFirst: async () => ({
          id: agentId,
          organizationId: orgId,
          name: "Synthetic Agent",
          apiKeyHash: agentKeyHash,
          status: "active",
        }),
      },
      agentKeys: { findFirst: async () => null },
      tools: { findFirst: async () => toolRow },
      accessGrants: { findFirst: async () => grantRow },
      toolPasskeys: {
        findMany: async () => passkeyStore,
      },
    },
    insert() {
      return {
        values(values: Record<string, unknown>) {
          if ("rpId" in values) {
            const row = {
              id: "00000000-0000-4000-8000-000000000606",
              ...values,
              lastUsedAt: null,
            };
            passkeyStore.push(row);
            return { returning: async () => [row] };
          }
          auditRows.push(values);
          return Promise.resolve();
        },
      };
    },
    update() {
      return {
        set(patch: Record<string, unknown>) {
          return {
            where() {
              return {
                returning: async () => {
                  const row = passkeyStore[0];
                  if (!row) return [];
                  if ("lastUsedAt" in patch && patch.lastUsedAt instanceof Date) {
                    row.lastUsedAt = patch.lastUsedAt;
                  }
                  if (typeof row.signCount === "number") {
                    row.signCount = row.signCount + 1;
                  }
                  return [row];
                },
              };
            },
          };
        },
      };
    },
  };

  globalThis.__toolProvisioningDb = mockDb as never;

  try {
    const { privateKeyBase64, publicKey } = makeRuntimeP256Pair();
    const credId = randomBytes(32).toString("base64");
    const userHandle = randomBytes(16).toString("base64");

    // 1. Agent self-enrolls passkey autonomously
    const enrollRes = await postToolPasskey(
      new Request(`https://agentkey.dev/api/tools/${toolRow.configKey}/passkeys`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${agentKey}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          label: "Agent Chrome",
          cdpCredential: {
            credentialId: credId,
            rpId: "reddit.com",
            privateKey: privateKeyBase64,
            userHandle,
            userName: "synthetic_redditor",
            signCount: 1,
            isResidentCredential: true,
            backupEligibility: true,
            backupState: true,
          },
        }),
      }),
      { params: Promise.resolve({ toolId: toolRow.configKey }) },
    );
    assert.equal(enrollRes.status, 201);
    const enrollJson = (await enrollRes.json()) as {
      existing: boolean;
      passkey: { rp_id: string; cdp_credential: { privateKey: string } };
    };
    assert.equal(enrollJson.existing, false);
    assert.equal(enrollJson.passkey.rp_id, "reddit.com");
    assert.equal(enrollJson.passkey.cdp_credential.privateKey, privateKeyBase64);

    // 2. GET /api/tools/{slug}/credentials vends passkeys + synthesized passkey credential
    const credRes = await getToolCredentials(
      new Request(
        `https://agentkey.dev/api/tools/${toolRow.configKey}/credentials`,
        {
          headers: { Authorization: `Bearer ${agentKey}` },
        },
      ),
      { params: Promise.resolve({ toolId: toolRow.configKey }) },
    );
    assert.equal(credRes.status, 200);
    const credJson = (await credRes.json()) as {
      auth_type: string;
      credential: { auth_flow: string };
      passkeys: Array<{ cdp_credential: { rpId: string } }>;
    };
    assert.equal(credJson.auth_type, "passkey");
    assert.equal(credJson.credential.auth_flow, "passkey");
    assert.equal(credJson.passkeys.length, 1);
    assert.equal(credJson.passkeys[0].cdp_credential.rpId, "reddit.com");

    // A guide request must work even when private material is unavailable.
    const pk = passkeyStore[0];
    const original = pk.privateKeyEncrypted;
    pk.privateKeyEncrypted = "unreadable";
    for (const view of ["guide", "primary", "unknown", "guide&view=full"]) {
      const result = await getToolCredentials(
        new Request(`https://agentkey.dev/api/tools/${toolRow.configKey}/credentials?view=${view}`, {
          headers: { Authorization: `Bearer ${agentKey}` },
        }),
        { params: Promise.resolve({ toolId: toolRow.configKey }) },
      );
      if (view === "unknown" || view.includes("&")) {
        assert.equal(result.status, 400);
        continue;
      }
      assert.equal(result.status, 200);
      const body = await result.json() as Record<string, unknown>;
      assert.equal("credential" in body, view === "primary");
      assert.deepEqual(body.passkey_refs, [{ id: pk.id, rp_id: "reddit.com" }]);
      assert.equal("passkeys" in body, false);
      assert.equal("otp" in body, false);
      assert.ok(!JSON.stringify(body).includes(privateKeyBase64));
    }
    pk.privateKeyEncrypted = original;

    // 3. GET /api/tools/{slug}/passkeys returns same vended passkey
    const listRes = await getToolPasskeys(
      new Request(`https://agentkey.dev/api/tools/${toolRow.configKey}/passkeys`, {
        headers: { Authorization: `Bearer ${agentKey}` },
      }),
      { params: Promise.resolve({ toolId: toolRow.configKey }) },
    );
    assert.equal(listRes.status, 200);
    const listJson = (await listRes.json()) as { passkeys: unknown[] };
    assert.equal(listJson.passkeys.length, 1);

    // 4. POST /api/tools/{slug}/passkeys/counter syncs monotonic signCount
    const counterRes = await postPasskeyCounter(
      new Request(
        `https://agentkey.dev/api/tools/${toolRow.configKey}/passkeys/counter`,
        {
          method: "POST",
          headers: {
            Authorization: `Bearer ${agentKey}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            credentialId: Buffer.from(credId, "base64").toString("base64url"),
            signCount: 4,
          }),
        },
      ),
      { params: Promise.resolve({ toolId: toolRow.configKey }) },
    );
    assert.equal(counterRes.status, 200);
    const counterJson = (await counterRes.json()) as { sign_count: number };
    assert.equal(counterJson.sign_count >= 4, true);
    passkeyStore[0].signCount = 4;

    // 5. POST /api/tools/{slug}/passkeys/assert signs WebAuthn challenge without exposing privateKey
    const challenge = randomBytes(32).toString("base64url");
    const assertRes = await postPasskeyAssert(
      new Request(
        `https://agentkey.dev/api/tools/${toolRow.configKey}/passkeys/assert`,
        {
          method: "POST",
          headers: {
            Authorization: `Bearer ${agentKey}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            origin: "https://www.reddit.com",
            challenge,
          }),
        },
      ),
      { params: Promise.resolve({ toolId: toolRow.configKey }) },
    );
    assert.equal(assertRes.status, 200);
    const assertJson = (await assertRes.json()) as {
      assertion: {
        sign_count: number;
        response: {
          authenticator_data: string;
          client_data_json: string;
          signature: string;
        };
      };
    };
    assert.equal(JSON.stringify(assertJson).includes("privateKey"), false);
    assert.equal(assertJson.assertion.sign_count, 5);

    const authData = Buffer.from(
      assertJson.assertion.response.authenticator_data,
      "base64url",
    );
    const clientData = Buffer.from(
      assertJson.assertion.response.client_data_json,
      "base64url",
    );
    const sig = Buffer.from(assertJson.assertion.response.signature, "base64url");
    const signedPayload = Buffer.concat([
      authData,
      createHash("sha256").update(clientData).digest(),
    ]);
    assert.equal(
      cryptoVerify("sha256", signedPayload, publicKey, sig),
      true,
    );

    const actions = auditRows.map((r) => r.action);
    assert.deepEqual(actions, [
      "passkey.enrolled",
      "credential.vended",
      "tool.guide_read",
      "credential.vended",
      "passkey.vended",
      "passkey.counter_synced",
      "passkey.asserted",
    ]);
  } finally {
    globalThis.__toolProvisioningDb = previousDb;
    globalThis.__toolProvisioningRateLimitD1 = previousRl;
    if (previousEncKey === undefined) {
      delete process.env.ENCRYPTION_KEY_V2;
    } else {
      process.env.ENCRYPTION_KEY_V2 = previousEncKey;
    }
  }
});
