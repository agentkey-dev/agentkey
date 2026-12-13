import { and, asc, eq, sql } from "drizzle-orm";

import { appendAuditLog } from "@/lib/audit";
import { decryptSecret, encryptSecret, passkeyContext } from "@/lib/crypto";
import { getDb, type DbScope } from "@/lib/db/client";
import {
  accessGrants,
  agents,
  toolPasskeys,
  tools,
  type AuditActorType,
} from "@/lib/db/schema";
import { AppError, type AgentRequestMetadata } from "@/lib/http";
import {
  assertOriginMatchesRpId,
  assertRpIdMatchesToolUrl,
  isDomainAlignedWithRpId,
  normalizeBase64Binary,
  normalizePasskeyEnrollInput,
  normalizeRpId,
  signWebAuthnAssertion,
  toPasskeySummary,
  toVendedPasskey,
  type PasskeySummary,
  type RawPasskeyEnrollPayload,
  type VendedPasskey,
} from "@/lib/passkeys";
import { isUuid } from "@/lib/validation";

const MAX_PASSKEYS_PER_TOOL = 25;

type AdminActor = {
  actorId: string;
  actorEmail: string;
  actorType?: "human" | "steward";
};

function formatRequestAuditMetadata(requestMetadata?: AgentRequestMetadata) {
  return {
    ip: requestMetadata?.ip?.slice(0, 45) ?? null,
    userAgent: requestMetadata?.userAgent?.slice(0, 256) ?? null,
    ...(requestMetadata?.caller ? { caller: requestMetadata.caller } : {}),
  };
}

async function logBestEffortPasskeyAudit(
  entry: Parameters<typeof appendAuditLog>[0],
) {
  try {
    await appendAuditLog(entry);
  } catch {
    // Refusal logging must not mask the primary HTTP error.
  }
}

export async function queryToolPasskeysForOrgSafe(
  db: Pick<DbScope, "query">,
  organizationId: string,
): Promise<Array<typeof toolPasskeys.$inferSelect>> {
  const queryApi = (
    db as unknown as {
      query?: {
        toolPasskeys?: {
          findMany?: (
            arg: unknown,
          ) => Promise<Array<typeof toolPasskeys.$inferSelect>>;
        };
      };
    }
  ).query?.toolPasskeys;

  if (!queryApi?.findMany) {
    return [];
  }

  return queryApi.findMany({
    where: eq(toolPasskeys.organizationId, organizationId),
    orderBy: asc(toolPasskeys.createdAt),
  });
}

export async function queryToolPasskeysByToolSafe(
  db: Pick<DbScope, "query">,
  organizationId: string,
  toolId: string,
): Promise<Array<typeof toolPasskeys.$inferSelect>> {
  const queryApi = (
    db as unknown as {
      query?: {
        toolPasskeys?: {
          findMany?: (
            arg: unknown,
          ) => Promise<Array<typeof toolPasskeys.$inferSelect>>;
        };
      };
    }
  ).query?.toolPasskeys;

  if (!queryApi?.findMany) {
    return [];
  }

  return queryApi.findMany({
    where: and(
      eq(toolPasskeys.organizationId, organizationId),
      eq(toolPasskeys.toolId, toolId),
    ),
    orderBy: asc(toolPasskeys.createdAt),
  });
}

export function filterVisiblePasskeyRows(
  rows: Array<typeof toolPasskeys.$inferSelect>,
  credentialMode: "shared" | "per_agent",
  agentId: string,
) {
  if (credentialMode === "per_agent") {
    return rows.filter((row) => row.agentId === agentId);
  }
  return rows.filter((row) => row.agentId === null || row.agentId === agentId);
}

async function findToolByIdOrSlug(
  db: ReturnType<typeof getDb>,
  organizationId: string,
  toolIdOrKey: string,
) {
  if (isUuid(toolIdOrKey)) {
    const byId = await db.query.tools.findFirst({
      where: and(
        eq(tools.id, toolIdOrKey),
        eq(tools.organizationId, organizationId),
      ),
    });
    if (byId) {
      return byId;
    }
    const lower = toolIdOrKey.toLowerCase();
    return db.query.tools.findFirst({
      where: and(
        eq(tools.configKey, lower),
        eq(tools.organizationId, organizationId),
      ),
    });
  }

  return db.query.tools.findFirst({
    where: and(
      eq(tools.configKey, toolIdOrKey),
      eq(tools.organizationId, organizationId),
    ),
  });
}

async function requireApprovedToolForAgentPasskey(
  db: ReturnType<typeof getDb>,
  organizationId: string,
  agentId: string,
  agentName: string,
  toolIdOrKey: string,
  requestMetadata?: AgentRequestMetadata,
) {
  const tool = await findToolByIdOrSlug(db, organizationId, toolIdOrKey);

  if (!tool) {
    await logBestEffortPasskeyAudit({
      organizationId,
      actorType: "agent",
      actorId: agentId,
      actorLabel: agentName,
      action: "passkey.refused",
      targetType: "tool",
      targetId: toolIdOrKey,
      metadata: {
        agentId,
        toolId: toolIdOrKey,
        toolName: null,
        reason: "tool_not_found",
        ...formatRequestAuditMetadata(requestMetadata),
      },
    });
    throw new AppError(
      "Tool not found.",
      404,
      "Check the tool ID or config_key slug. Use GET /api/tools to browse available tools and their IDs.",
    );
  }

  const grant = await db.query.accessGrants.findFirst({
    where: and(
      eq(accessGrants.organizationId, organizationId),
      eq(accessGrants.agentId, agentId),
      eq(accessGrants.toolId, tool.id),
    ),
  });

  if (!grant || grant.status !== "approved") {
    let hint =
      "Request access first via POST /api/tools/{tool_id}/request with a reason.";
    let refusalReason = "grant_none";
    if (grant) {
      refusalReason = `grant_${grant.status}`;
      if (grant.status === "pending") {
        hint =
          "Your request is pending human review. Check status via GET /api/tools.";
      } else if (grant.status === "denied") {
        hint =
          "Your request was denied. Check GET /api/tools for the denial_reason.";
      } else if (grant.status === "revoked") {
        hint =
          "Your access was revoked. Submit a new request via POST /api/tools/{tool_id}/request.";
      }
    }
    await logBestEffortPasskeyAudit({
      organizationId,
      actorType: "agent",
      actorId: agentId,
      actorLabel: agentName,
      action: "passkey.refused",
      targetType: "tool",
      targetId: tool.id,
      metadata: {
        agentId,
        toolId: tool.id,
        toolName: tool.name,
        reason: refusalReason,
        ...formatRequestAuditMetadata(requestMetadata),
      },
    });
    throw new AppError(
      "This tool has not been approved for the agent.",
      403,
      hint,
    );
  }

  if (
    tool.credentialMode === "shared" &&
    tool.credentialExpiresAt &&
    tool.credentialExpiresAt.getTime() <= Date.now()
  ) {
    await logBestEffortPasskeyAudit({
      organizationId,
      actorType: "agent",
      actorId: agentId,
      actorLabel: agentName,
      action: "passkey.refused",
      targetType: "tool",
      targetId: tool.id,
      metadata: {
        agentId,
        toolId: tool.id,
        toolName: tool.name,
        reason: "credential_expired",
        ...formatRequestAuditMetadata(requestMetadata),
      },
    });
    throw new AppError(
      "Credential has expired.",
      403,
      "Ask an admin to rotate the credential and update its expiration date.",
    );
  }

  return { tool, grant };
}

export function decryptPasskeysForAgent(
  rows: Array<typeof toolPasskeys.$inferSelect>,
): VendedPasskey[] {
  return rows.map((row) =>
    toVendedPasskey(row, decryptSecret(row.privateKeyEncrypted,
      passkeyContext(row.organizationId, row.toolId, row.agentId, row.rpId, row.credentialId))),
  );
}

export async function getPasskeysForAgent(
  organizationId: string,
  agentId: string,
  toolIdOrKey: string,
  agentName: string,
  requestMetadata?: AgentRequestMetadata,
) {
  const db = getDb();
  const { tool } = await requireApprovedToolForAgentPasskey(
    db,
    organizationId,
    agentId,
    agentName,
    toolIdOrKey,
    requestMetadata,
  );

  const allRows = await queryToolPasskeysByToolSafe(
    db,
    organizationId,
    tool.id,
  );
  const visibleRows = filterVisiblePasskeyRows(
    allRows,
    tool.credentialMode,
    agentId,
  );
  const passkeys = decryptPasskeysForAgent(visibleRows);

  await appendAuditLog({
    organizationId,
    actorType: "agent",
    actorId: agentId,
    actorLabel: agentName,
    action: "passkey.vended",
    targetType: "tool",
    targetId: tool.id,
    metadata: {
      agentId,
      toolId: tool.id,
      toolName: tool.name,
      passkeyCount: passkeys.length,
      ...formatRequestAuditMetadata(requestMetadata),
    },
  });

  return {
    toolId: tool.id,
    configKey: tool.configKey,
    toolName: tool.name,
    passkeys,
  };
}

export async function enrollPasskeyForAgent(
  organizationId: string,
  agentId: string,
  toolIdOrKey: string,
  input: RawPasskeyEnrollPayload,
  agentName: string,
  requestMetadata?: AgentRequestMetadata,
) {
  const db = getDb();
  const { tool } = await requireApprovedToolForAgentPasskey(
    db,
    organizationId,
    agentId,
    agentName,
    toolIdOrKey,
    requestMetadata,
  );

  if (tool.authMetadata?.allowAgentPasskeyEnroll === false) {
    await logBestEffortPasskeyAudit({
      organizationId,
      actorType: "agent",
      actorId: agentId,
      actorLabel: agentName,
      action: "passkey.refused",
      targetType: "tool",
      targetId: tool.id,
      metadata: {
        agentId,
        toolId: tool.id,
        toolName: tool.name,
        reason: "agent_enroll_disabled",
        ...formatRequestAuditMetadata(requestMetadata),
      },
    });
    throw new AppError(
      "Autonomous passkey enrollment is disabled for this tool.",
      403,
      "Ask an admin to enable allowAgentPasskeyEnroll or register the passkey via the admin API.",
    );
  }

  const normalized = normalizePasskeyEnrollInput(input);
  assertRpIdMatchesToolUrl(normalized.rpId, tool.url);

  const existingRows = await queryToolPasskeysByToolSafe(
    db,
    organizationId,
    tool.id,
  );
  const matching = existingRows.find(
    (row) => row.credentialId === normalized.credentialId,
  );

  if (matching) {
    if (
      matching.publicKeyFingerprint !== normalized.publicKeyFingerprint ||
      (tool.credentialMode === "per_agent" && matching.agentId !== agentId)
    ) {
      throw new AppError(
        "A passkey with this credentialId already exists on this tool with different key material.",
        409,
      );
    }

    const nextSignCount = Math.max(matching.signCount, normalized.signCount);
    const now = new Date();
    const [updated] =
      nextSignCount > matching.signCount
        ? await db
            .update(toolPasskeys)
            .set({
              signCount: sql`case when ${toolPasskeys.signCount} < ${nextSignCount} then ${nextSignCount} else ${toolPasskeys.signCount} end`,
              updatedAt: now,
            })
            .where(
              and(
                eq(toolPasskeys.id, matching.id),
                eq(toolPasskeys.organizationId, organizationId),
              ),
            )
            .returning()
        : [matching];

    const resolved = updated ?? { ...matching, signCount: nextSignCount };
    return {
      toolId: tool.id,
      configKey: tool.configKey,
      toolName: tool.name,
      existing: true,
      passkey: toVendedPasskey(resolved, normalized.privateKeyBase64),
    };
  }

  if (existingRows.length >= MAX_PASSKEYS_PER_TOOL) {
    throw new AppError(
      `Maximum of ${MAX_PASSKEYS_PER_TOOL} passkeys reached for this tool.`,
      409,
      "Ask an admin to remove unused passkeys before enrolling another.",
    );
  }

  const now = new Date();
  const targetAgentId = tool.credentialMode === "per_agent" ? agentId : null;
  const [created] = await db
    .insert(toolPasskeys)
    .values({
      organizationId,
      toolId: tool.id,
      agentId: targetAgentId,
      label: normalized.label,
      rpId: normalized.rpId,
      credentialId: normalized.credentialId,
      userHandle: normalized.userHandle,
      userName: normalized.userName,
      userDisplayName: normalized.userDisplayName,
      algorithm: normalized.algorithm,
      publicKeyFingerprint: normalized.publicKeyFingerprint,
      privateKeyEncrypted: encryptSecret(normalized.privateKeyBase64,
        passkeyContext(organizationId, tool.id, targetAgentId, normalized.rpId, normalized.credentialId)),
      isResidentCredential: normalized.isResidentCredential,
      backupEligibility: normalized.backupEligibility,
      backupState: normalized.backupState,
      signCount: normalized.signCount,
      enrolledByActorType: "agent",
      enrolledByActorId: agentId,
      enrolledByActorLabel: agentName,
      createdAt: now,
      updatedAt: now,
    })
    .returning();

  await appendAuditLog({
    organizationId,
    actorType: "agent",
    actorId: agentId,
    actorLabel: agentName,
    action: "passkey.enrolled",
    targetType: "tool",
    targetId: tool.id,
    metadata: {
      agentId,
      toolId: tool.id,
      toolName: tool.name,
      passkeyId: created.id,
      label: created.label,
      rpId: created.rpId,
      algorithm: created.algorithm,
      publicKeyFingerprint: created.publicKeyFingerprint,
      ...formatRequestAuditMetadata(requestMetadata),
    },
  });

  return {
    toolId: tool.id,
    configKey: tool.configKey,
    toolName: tool.name,
    existing: false,
    passkey: toVendedPasskey(created, normalized.privateKeyBase64),
  };
}

export async function syncPasskeyCounterForAgent(
  organizationId: string,
  agentId: string,
  toolIdOrKey: string,
  input: {
    passkeyId?: string;
    credentialId?: string;
    signCount: number;
  },
  agentName: string,
  requestMetadata?: AgentRequestMetadata,
) {
  const db = getDb();
  const { tool } = await requireApprovedToolForAgentPasskey(
    db,
    organizationId,
    agentId,
    agentName,
    toolIdOrKey,
    requestMetadata,
  );

  const visibleRows = filterVisiblePasskeyRows(
    await queryToolPasskeysByToolSafe(db, organizationId, tool.id),
    tool.credentialMode,
    agentId,
  );

  const normalizedCredId = input.credentialId
    ? normalizeBase64Binary(input.credentialId, "credentialId", {
        minBytes: 8,
        maxBytes: 1024,
      }).base64
    : null;

  const target = visibleRows.find((row) => {
    if (input.passkeyId && row.id === input.passkeyId) {
      return true;
    }
    if (normalizedCredId && row.credentialId === normalizedCredId) {
      return true;
    }
    return false;
  });

  if (!target) {
    throw new AppError(
      "Passkey not found on this tool.",
      404,
      "Check GET /api/tools/{tool_id}/passkeys for valid passkey IDs and credential_id values.",
    );
  }

  const previousSignCount = target.signCount;
  const nextSignCount = Math.max(previousSignCount, input.signCount);
  const now = new Date();
  const [updated] = await db
    .update(toolPasskeys)
    .set({
      signCount: sql`case when ${toolPasskeys.signCount} < ${nextSignCount} then ${nextSignCount} else ${toolPasskeys.signCount} end`,
      lastUsedAt: now,
      updatedAt: now,
    })
    .where(
      and(
        eq(toolPasskeys.id, target.id),
        eq(toolPasskeys.organizationId, organizationId),
      ),
    )
    .returning();

  const effectiveSignCount = Math.max(
    updated?.signCount ?? nextSignCount,
    nextSignCount,
  );

  await appendAuditLog({
    organizationId,
    actorType: "agent",
    actorId: agentId,
    actorLabel: agentName,
    action: "passkey.counter_synced",
    targetType: "tool",
    targetId: tool.id,
    metadata: {
      agentId,
      toolId: tool.id,
      toolName: tool.name,
      passkeyId: target.id,
      rpId: target.rpId,
      previousSignCount,
      signCount: effectiveSignCount,
      ...formatRequestAuditMetadata(requestMetadata),
    },
  });

  return {
    tool_id: tool.id,
    config_key: tool.configKey,
    passkey_id: target.id,
    credential_id: target.credentialId,
    previous_sign_count: previousSignCount,
    sign_count: effectiveSignCount,
    updated: effectiveSignCount > previousSignCount,
  };
}

export async function assertPasskeyForAgent(
  organizationId: string,
  agentId: string,
  toolIdOrKey: string,
  input: {
    passkeyId?: string;
    credentialId?: string;
    rpId?: string;
    origin: string;
    challenge: string;
    userVerification?: "required" | "preferred" | "discouraged";
  },
  agentName: string,
  requestMetadata?: AgentRequestMetadata,
) {
  const db = getDb();
  const { tool } = await requireApprovedToolForAgentPasskey(
    db,
    organizationId,
    agentId,
    agentName,
    toolIdOrKey,
    requestMetadata,
  );

  const visibleRows = filterVisiblePasskeyRows(
    await queryToolPasskeysByToolSafe(db, organizationId, tool.id),
    tool.credentialMode,
    agentId,
  );

  if (visibleRows.length === 0) {
    await logBestEffortPasskeyAudit({
      organizationId,
      actorType: "agent",
      actorId: agentId,
      actorLabel: agentName,
      action: "passkey.refused",
      targetType: "tool",
      targetId: tool.id,
      metadata: {
        agentId,
        toolId: tool.id,
        toolName: tool.name,
        reason: "passkey_not_configured",
        ...formatRequestAuditMetadata(requestMetadata),
      },
    });
    throw new AppError(
      "No passkey is configured for this tool.",
      404,
      "Enroll a passkey first via POST /api/tools/{tool_id}/passkeys.",
    );
  }

  let originHost: string;
  try {
    originHost = new URL(input.origin).hostname.toLowerCase();
  } catch {
    throw new AppError("origin must be a valid URL origin.", 400);
  }

  const normalizedCredId = input.credentialId
    ? normalizeBase64Binary(input.credentialId, "credentialId", {
        minBytes: 8,
        maxBytes: 1024,
      }).base64
    : null;
  const requestedRpId = input.rpId ? normalizeRpId(input.rpId) : null;

  const target = visibleRows.find((row) => {
    if (input.passkeyId) {
      return row.id === input.passkeyId;
    }
    if (normalizedCredId) {
      return row.credentialId === normalizedCredId;
    }
    if (requestedRpId) {
      return row.rpId === requestedRpId;
    }
    return originHost === row.rpId || originHost.endsWith(`.${row.rpId}`);
  });

  if (!target) {
    throw new AppError(
      "No enrolled passkey on this tool matches the requested rpId, origin, or credentialId.",
      404,
    );
  }

  assertOriginMatchesRpId(input.origin, target.rpId);

  const previousSignCount = target.signCount;
  const now = new Date();
  const [updated] = await db
    .update(toolPasskeys)
    .set({
      signCount: sql`${toolPasskeys.signCount} + 1`,
      lastUsedAt: now,
      updatedAt: now,
    })
    .where(
      and(
        eq(toolPasskeys.id, target.id),
        eq(toolPasskeys.organizationId, organizationId),
      ),
    )
    .returning();

  const nextSignCount =
    typeof updated?.signCount === "number" &&
    updated.signCount > previousSignCount
      ? updated.signCount
      : previousSignCount + 1;

  const decryptedPrivateKey = decryptSecret(target.privateKeyEncrypted,
      passkeyContext(target.organizationId, target.toolId, target.agentId, target.rpId, target.credentialId));
  const assertion = signWebAuthnAssertion({
    rpId: target.rpId,
    origin: input.origin,
    challenge: input.challenge,
    signCount: nextSignCount,
    privateKeyBase64: decryptedPrivateKey,
    algorithm: target.algorithm,
    credentialIdBase64: target.credentialId,
    userHandleBase64: target.userHandle,
    backupEligibility: Boolean(target.backupEligibility),
    backupState: Boolean(target.backupState),
    userVerification: input.userVerification,
  });

  await appendAuditLog({
    organizationId,
    actorType: "agent",
    actorId: agentId,
    actorLabel: agentName,
    action: "passkey.asserted",
    targetType: "tool",
    targetId: tool.id,
    metadata: {
      agentId,
      toolId: tool.id,
      toolName: tool.name,
      passkeyId: target.id,
      rpId: target.rpId,
      origin: new URL(input.origin).origin,
      signCount: nextSignCount,
      ...formatRequestAuditMetadata(requestMetadata),
    },
  });

  return {
    tool_id: tool.id,
    config_key: tool.configKey,
    tool_name: tool.name,
    passkey_id: target.id,
    assertion,
  };
}

export async function listToolPasskeysForAdmin(
  organizationId: string,
  toolId: string,
): Promise<{
  toolId: string;
  toolName: string;
  passkeys: PasskeySummary[];
}> {
  const db = getDb();
  const tool = await db.query.tools.findFirst({
    where: and(eq(tools.id, toolId), eq(tools.organizationId, organizationId)),
  });

  if (!tool) {
    throw new AppError("Tool not found.", 404);
  }

  const rows = await queryToolPasskeysByToolSafe(db, organizationId, tool.id);
  return {
    toolId: tool.id,
    toolName: tool.name,
    passkeys: rows.map(toPasskeySummary),
  };
}

export async function createToolPasskeyForAdmin(
  organizationId: string,
  toolId: string,
  input: RawPasskeyEnrollPayload & { agentId?: string | null },
  actor: AdminActor,
) {
  const db = getDb();
  const tool = await db.query.tools.findFirst({
    where: and(eq(tools.id, toolId), eq(tools.organizationId, organizationId)),
  });

  if (!tool) {
    throw new AppError("Tool not found.", 404);
  }

  let targetAgentId: string | null = null;
  if (tool.credentialMode === "per_agent") {
    if (!input.agentId) {
      throw new AppError(
        "Per-agent tools require agentId when adding a passkey.",
        400,
      );
    }
    const agent = await db.query.agents.findFirst({
      where: and(
        eq(agents.id, input.agentId),
        eq(agents.organizationId, organizationId),
      ),
    });
    if (!agent) {
      throw new AppError("Agent not found.", 404);
    }
    targetAgentId = agent.id;
  }

  const normalized = normalizePasskeyEnrollInput(input);
  if (
    tool.url &&
    normalized.rpId !== "localhost" &&
    (() => {
      try {
        const host = new URL(tool.url).hostname.toLowerCase();
        return host !== "localhost" && !isDomainAlignedWithRpId(host, normalized.rpId);
      } catch {
        return false;
      }
    })()
  ) {
    assertRpIdMatchesToolUrl(normalized.rpId, tool.url);
  }

  const existingRows = await queryToolPasskeysByToolSafe(
    db,
    organizationId,
    tool.id,
  );

  if (
    existingRows.some((row) => row.credentialId === normalized.credentialId)
  ) {
    throw new AppError(
      "A passkey with this credentialId is already stored on this tool.",
      409,
    );
  }

  if (existingRows.length >= MAX_PASSKEYS_PER_TOOL) {
    throw new AppError(
      `Maximum of ${MAX_PASSKEYS_PER_TOOL} passkeys reached for this tool.`,
      409,
    );
  }

  const actorType: AuditActorType = actor.actorType ?? "human";
  const now = new Date();
  const [created] = await db
    .insert(toolPasskeys)
    .values({
      organizationId,
      toolId: tool.id,
      agentId: targetAgentId,
      label: normalized.label,
      rpId: normalized.rpId,
      credentialId: normalized.credentialId,
      userHandle: normalized.userHandle,
      userName: normalized.userName,
      userDisplayName: normalized.userDisplayName,
      algorithm: normalized.algorithm,
      publicKeyFingerprint: normalized.publicKeyFingerprint,
      privateKeyEncrypted: encryptSecret(normalized.privateKeyBase64,
        passkeyContext(organizationId, tool.id, targetAgentId, normalized.rpId, normalized.credentialId)),
      isResidentCredential: normalized.isResidentCredential,
      backupEligibility: normalized.backupEligibility,
      backupState: normalized.backupState,
      signCount: normalized.signCount,
      enrolledByActorType: actorType,
      enrolledByActorId: actor.actorId,
      enrolledByActorLabel: actor.actorEmail,
      createdAt: now,
      updatedAt: now,
    })
    .returning();

  await appendAuditLog({
    organizationId,
    actorType,
    actorId: actor.actorId,
    actorLabel: actor.actorEmail,
    action: "passkey.enrolled",
    targetType: "tool",
    targetId: tool.id,
    metadata: {
      toolId: tool.id,
      toolName: tool.name,
      passkeyId: created.id,
      label: created.label,
      rpId: created.rpId,
      algorithm: created.algorithm,
      publicKeyFingerprint: created.publicKeyFingerprint,
      ...(targetAgentId ? { agentId: targetAgentId } : {}),
    },
  });

  return {
    passkey: toPasskeySummary(created),
    ...(input.generate
      ? {
          cdp_credential: toVendedPasskey(
            created,
            normalized.privateKeyBase64,
          ).cdp_credential,
        }
      : {}),
  };
}

export async function deleteToolPasskeyForAdmin(
  organizationId: string,
  toolId: string,
  passkeyId: string,
  actor: AdminActor,
) {
  const db = getDb();
  const tool = await db.query.tools.findFirst({
    where: and(eq(tools.id, toolId), eq(tools.organizationId, organizationId)),
  });

  if (!tool) {
    throw new AppError("Tool not found.", 404);
  }

  const [deleted] = await db
    .delete(toolPasskeys)
    .where(
      and(
        eq(toolPasskeys.id, passkeyId),
        eq(toolPasskeys.toolId, toolId),
        eq(toolPasskeys.organizationId, organizationId),
      ),
    )
    .returning();

  if (!deleted) {
    throw new AppError("Passkey not found.", 404);
  }

  const actorType: AuditActorType = actor.actorType ?? "human";
  await appendAuditLog({
    organizationId,
    actorType,
    actorId: actor.actorId,
    actorLabel: actor.actorEmail,
    action: "passkey.deleted",
    targetType: "tool",
    targetId: tool.id,
    metadata: {
      toolId: tool.id,
      toolName: tool.name,
      passkeyId: deleted.id,
      label: deleted.label,
      rpId: deleted.rpId,
      publicKeyFingerprint: deleted.publicKeyFingerprint,
    },
  });

  return {
    ok: true,
    tool_id: tool.id,
    passkey_id: deleted.id,
  };
}
