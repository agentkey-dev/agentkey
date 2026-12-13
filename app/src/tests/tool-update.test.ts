import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import test from "node:test";
import { decryptSecret, encryptSecret, toolContext } from "@/lib/crypto";
import {
  accessGrants,
  auditLog,
  toolInstructionSuggestions,
  toolInstructionVersions,
  tools,
} from "@/lib/db/schema";
import { createTool, updateTool } from "@/lib/services/admin";
import { createToolSchema } from "@/lib/validation";

test("only shared tools can be created with an expiry, including exact timestamps", async () => {
  const input = {
    name: "Synthetic",
    authType: "passkey",
    credentialMode: "shared",
    credentialExpiresAt: "2027-01-03T11:21:02.103Z",
  };
  assert.equal(createToolSchema.safeParse({ ...input, credentialMode: "per_agent" }).success, false);
  assert.equal(createToolSchema.safeParse({ ...input, credentialExpiresAt: "tomorrow" }).success, false);
  let stored: Record<string, unknown> = {};
  const db = {
    query: { toolSuggestions: { findMany: async () => [] } },
    select: () => ({
      from() { return this; },
      innerJoin() { return this; },
      where() { return this; },
      orderBy: async () => [],
    }),
    insert: (table: unknown) => ({
      values(values: Record<string, unknown>) {
        if (table === tools) stored = values;
        return { returning: async () => [{ id: "synthetic-id", ...values }] };
      },
    }),
    update: () => ({
      set: () => ({ where: () => ({ returning: async () => [stored] }) }),
    }),
  };
  const tool = await createTool("org-1", createToolSchema.parse(input),
    { actorId: "admin-1", actorEmail: "admin@example.invalid" }, { db: db as never });
  assert.deepEqual(stored.credentialExpiresAt, new Date(input.credentialExpiresAt));
  assert.equal(tool.credentialExpiresAt, stored.credentialExpiresAt);
});

test("tool rotation preserves multiline credentials and returns existing access", async () => {
  const previousDb = globalThis.__toolProvisioningDb;
  const previousEncryptionKey = process.env.ENCRYPTION_KEY;
  process.env.ENCRYPTION_KEY = randomBytes(32).toString("base64");
  const originalCredential = "synthetic original credential";
  const multilineCredential = "Application key: synthetic application\nApplication secret: synthetic secret\nConsumer Key: synthetic consumer";
  let stored = {
    id: "tool-1", organizationId: "org-1", configKey: "example", name: "Example",
    description: "Synthetic tool", url: null, authType: "other", credentialMode: "shared",
    instructions: "Synthetic instructions", currentInstructionVersionId: "version-1",
    credentialEncrypted: encryptSecret(originalCredential), totpSecretEncrypted: null,
    credentialLastRotatedAt: new Date("2026-01-01"), credentialExpiresAt: new Date("2027-01-03T11:21:02.103Z"),
  };
  process.env.ENCRYPTION_KEY_V2 = randomBytes(32).toString("base64");
  const grants = [
    { requestId: "grant-1", toolId: "tool-1", agentId: "agent-1", agentName: "Approved agent", status: "approved" },
    { requestId: "grant-2", toolId: "tool-1", agentId: "agent-2", agentName: "Pending agent", status: "pending" },
  ];
  const auditRows: Array<Record<string, unknown>> = [];
  const db = {
    query: {
      tools: { findFirst: async () => stored },
      toolSuggestions: { findMany: async () => [] },
    },
    insert(table: unknown) {
      return { values(values: Record<string, unknown>) {
        if (table === toolInstructionVersions) return { returning: async () => [{ ...values, id: "version-2" }] };
        assert.equal(table, auditLog);
        auditRows.push(values);
        return Promise.resolve();
      } };
    },
    update(table: unknown) {
      assert.equal(table, tools, "credential rotation must not modify access grants");
      return { set(values: Record<string, unknown>) {
        return { where() { return { returning: async () => {
          stored = { ...stored, ...values };
          return [stored];
        } }; } };
      } };
    },
    select() {
      return {
        from(table: unknown) { assert.equal(table, accessGrants); return this; },
        innerJoin() { return this; },
        where() { return this; },
        orderBy: async () => grants,
      };
    },
  };
  globalThis.__toolProvisioningDb = db as never;
  try {
    const updated = await updateTool("org-1", "tool-1", { credential: multilineCredential }, { actorId: "admin-1", actorEmail: "admin@example.invalid" });
    assert.match(stored.credentialEncrypted, /^v2\./);
    assert.equal(decryptSecret(stored.credentialEncrypted, toolContext("credential", "org-1", "tool-1")), multilineCredential);
    assert.equal(updated.approvedAgents, 1);
    assert.equal(updated.pendingAgents, 1);
    assert.deepEqual(updated.approvedAgentList, [{ agentId: "agent-1", agentName: "Approved agent" }]);
    assert.deepEqual(updated.pendingAgentList, [{ agentId: "agent-2", agentName: "Pending agent", requestId: "grant-2" }]);
    assert.equal("credentialEncrypted" in updated, false);
    assert.equal(JSON.stringify(auditRows).includes(multilineCredential), false);

    const ciphertext = stored.credentialEncrypted;
    const rotatedAt = stored.credentialLastRotatedAt;
    await updateTool("org-1", "tool-1", { credential: "", name: "Renamed" }, { actorId: "admin-1", actorEmail: "admin@example.invalid" });
    assert.equal(stored.credentialEncrypted, ciphertext, "saving metadata with a blank field must not rotate again");
    assert.equal(stored.credentialLastRotatedAt, rotatedAt);
    assert.equal(stored.credentialExpiresAt.toISOString(), "2027-01-03T11:21:02.103Z");
    await updateTool("org-1", "tool-1", { credentialExpiresAt: null }, { actorId: "admin-1", actorEmail: "admin@example.invalid" });
    assert.equal(stored.credentialExpiresAt, null);
  } finally {
    globalThis.__toolProvisioningDb = previousDb;
    delete process.env.ENCRYPTION_KEY_V2;
    if (previousEncryptionKey === undefined) delete process.env.ENCRYPTION_KEY;
    else process.env.ENCRYPTION_KEY = previousEncryptionKey;
  }
});

test("accepting a pending instruction suggestion succeeds even after currentInstructionVersionId advanced", async () => {
  const previousDb = globalThis.__toolProvisioningDb;
  let stored = {
    id: "tool-1", organizationId: "org-1", configKey: "example", name: "Example",
    description: "Synthetic tool", url: null, authType: "api_key" as const, credentialMode: "shared" as const,
    instructions: "Initial guide v2", currentInstructionVersionId: "version-2",
    credentialEncrypted: "enc", totpSecretEncrypted: null,
    credentialLastRotatedAt: null, credentialExpiresAt: null,
  };
  let suggestion = {
    id: "00000000-0000-4000-8000-000000000001",
    organizationId: "org-1",
    toolId: "tool-1",
    baseVersionId: "version-1",
    learned: "Pass --profile example.",
    status: "pending" as "pending" | "accepted",
    acceptedVersionId: null as string | null,
  };
  const db = {
    query: {
      tools: { findFirst: async () => stored },
      toolInstructionSuggestions: { findFirst: async () => suggestion },
      toolSuggestions: { findMany: async () => [] },
    },
    insert(table: unknown) {
      return {
        values(values: Record<string, unknown>) {
          if (table === toolInstructionVersions) {
            return { returning: async () => [{ ...values, id: "version-3" }] };
          }
          assert.equal(table, auditLog);
          return Promise.resolve();
        },
      };
    },
    update(table: unknown) {
      return {
        set(values: Record<string, unknown>) {
          return {
            where() {
              if (table === toolInstructionSuggestions) {
                suggestion = { ...suggestion, ...(values as Partial<typeof suggestion>) };
                return Promise.resolve();
              }
              assert.equal(table, tools);
              return {
                returning: async () => {
                  stored = { ...stored, ...(values as Partial<typeof stored>) };
                  return [stored];
                },
              };
            },
          };
        },
      };
    },
    select() {
      return {
        from() { return this; },
        innerJoin() { return this; },
        where() { return this; },
        orderBy: async () => [],
      };
    },
  };
  globalThis.__toolProvisioningDb = db as never;
  try {
    await updateTool(
      "org-1",
      "tool-1",
      {
        instructions: "Initial guide v2\n\nPass --profile example.",
        acceptedInstructionSuggestionId: suggestion.id,
      },
      { actorId: "admin-1", actorEmail: "admin@example.invalid" },
    );
    assert.equal(stored.currentInstructionVersionId, "version-3");
    assert.equal(suggestion.status, "accepted");
    assert.equal(suggestion.acceptedVersionId, "version-3");
  } finally {
    globalThis.__toolProvisioningDb = previousDb;
  }
});
