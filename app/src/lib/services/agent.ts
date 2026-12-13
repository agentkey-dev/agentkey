import { and, desc, eq } from "drizzle-orm";

import { appendAuditLog } from "@/lib/audit";
import { assertGrantCanBeRequested } from "@/lib/core/grants";
import { decryptSecret, toolContext } from "@/lib/crypto";
import { getDb } from "@/lib/db/client";
import { accessGrants, tools } from "@/lib/db/schema";
import { AppError, type AgentRequestMetadata } from "@/lib/http";
import {
  notifyAccessRequestCreated,
  notifyInstructionSuggestionCreated,
  notifyToolSuggestionCreated,
} from "@/lib/services/notifications";
import { suggestToolInstruction as createToolInstructionSuggestion } from "@/lib/services/tool-instructions";
import { suggestTool as createToolSuggestion } from "@/lib/services/tool-suggestions";
import {
  decryptPasskeysForAgent,
  filterVisiblePasskeyRows,
  queryToolPasskeysByToolSafe,
  queryToolPasskeysForOrgSafe,
} from "@/lib/services/passkeys";
import { generateTotpSnapshot } from "@/lib/totp-server";
import { isUuid } from "@/lib/validation";

async function findToolForAgent(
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

function formatRequestAuditMetadata(requestMetadata?: AgentRequestMetadata) {
  return {
    ip: requestMetadata?.ip?.slice(0, 45) ?? null,
    userAgent: requestMetadata?.userAgent?.slice(0, 256) ?? null,
    ...(requestMetadata?.caller ? { caller: requestMetadata.caller } : {}),
  };
}

async function logBestEffortAgentAudit(
  entry: Parameters<typeof appendAuditLog>[0],
) {
  try {
    await appendAuditLog(entry);
  } catch {
    // Audit logging on refused requests must never mask the primary 4xx/5xx error.
  }
}

export async function listToolsForAgent(
  organizationId: string,
  agentId: string,
) {
  const db = getDb();
  const [toolRows, grantRows, passkeyRows] = await Promise.all([
    db.query.tools.findMany({
      where: eq(tools.organizationId, organizationId),
      orderBy: desc(tools.createdAt),
    }),
    db.query.accessGrants.findMany({
      where: and(
        eq(accessGrants.organizationId, organizationId),
        eq(accessGrants.agentId, agentId),
      ),
    }),
    queryToolPasskeysForOrgSafe(db, organizationId),
  ]);

  const grantByTool = new Map(grantRows.map((grant) => [grant.toolId, grant]));
  const passkeysByTool = new Map<string, typeof passkeyRows>();
  for (const pk of passkeyRows) {
    const list = passkeysByTool.get(pk.toolId) ?? [];
    list.push(pk);
    passkeysByTool.set(pk.toolId, list);
  }

  return toolRows.map((tool) => {
    const grant = grantByTool.get(tool.id);
    const visiblePasskeys = filterVisiblePasskeyRows(
      passkeysByTool.get(tool.id) ?? [],
      tool.credentialMode,
      agentId,
    );

    return {
      id: tool.id,
      config_key: tool.configKey,
      name: tool.name,
      description: tool.description,
      ...(tool.url ? { url: tool.url } : {}),
      auth_type: tool.authType,
      totp_configured: Boolean(
        tool.credentialMode === "shared"
          ? tool.totpSecretEncrypted
          : grant?.totpSecretEncrypted,
      ),
      passkey_configured: visiblePasskeys.length > 0,
      passkey_count: visiblePasskeys.length,
      your_access: grant?.status ?? "none",
      denial_reason: grant?.denialReason ?? undefined,
    };
  });
}

export async function requestAccess(
  organizationId: string,
  agentId: string,
  toolId: string,
  reason: string,
  agentName: string,
  appOrigin?: string,
  requestMetadata?: AgentRequestMetadata,
) {
  const db = getDb();
  const tool = await findToolForAgent(db, organizationId, toolId);

  if (!tool) {
    await logBestEffortAgentAudit({
      organizationId,
      actorType: "agent",
      actorId: agentId,
      actorLabel: agentName,
      action: "grant.request_rejected",
      targetType: "tool",
      targetId: toolId,
      metadata: {
        agentId,
        toolId,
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

  const resolvedToolId = tool.id;

  const existing = await db.query.accessGrants.findFirst({
    where: and(
      eq(accessGrants.organizationId, organizationId),
      eq(accessGrants.agentId, agentId),
      eq(accessGrants.toolId, resolvedToolId),
    ),
  });

  try {
    assertGrantCanBeRequested(existing);
  } catch (error) {
    await logBestEffortAgentAudit({
      organizationId,
      actorType: "agent",
      actorId: agentId,
      actorLabel: agentName,
      action: "grant.request_rejected",
      targetType: "tool",
      targetId: resolvedToolId,
      metadata: {
        agentId,
        toolId: resolvedToolId,
        toolName: tool.name,
        reason: existing?.status === "approved" ? "already_approved" : "already_pending",
        ...formatRequestAuditMetadata(requestMetadata),
      },
    });
    throw error;
  }

  let grantId = existing?.id;
  let requestedAt = new Date();

  if (existing) {
    const [updated] = await db
      .update(accessGrants)
      .set({
        status: "pending",
        reason,
        denialReason: null,
        credentialEncrypted: null,
        totpSecretEncrypted: null,
        requestedAt,
        decidedByUserId: null,
        decidedByEmail: null,
        decidedAt: null,
        updatedAt: new Date(),
      })
      .where(eq(accessGrants.id, existing.id))
      .returning();

    grantId = updated.id;
  } else {
    const [created] = await db
      .insert(accessGrants)
      .values({
        organizationId,
        agentId,
        toolId: resolvedToolId,
        status: "pending",
        reason,
        requestedAt,
      })
      .returning();

    grantId = created.id;
    requestedAt = created.requestedAt;
  }

  await appendAuditLog({
    organizationId,
    actorType: "agent",
    actorId: agentId,
    actorLabel: agentName,
    action: "grant.requested",
    targetType: "access_grant",
    targetId: grantId,
    metadata: {
      agentId,
      toolId: resolvedToolId,
      toolName: tool.name,
      ...(requestMetadata?.caller ? { caller: requestMetadata.caller } : {}),
    },
  });

  if (appOrigin) {
    try {
      await notifyAccessRequestCreated({
        organizationId,
        agentId,
        agentName,
        toolId: resolvedToolId,
        toolName: tool.name,
        reason,
        requestId: grantId,
        requestedAt,
        appOrigin,
      });
    } catch {
      console.error("Failed to notify access request destinations");
    }
  }

  return { requestId: grantId };
}

export async function reportRenewalFailureForAgent(
  organizationId: string,
  agentId: string,
  toolId: string,
  agentName: string,
  requestMetadata: AgentRequestMetadata,
  notify: (organizationId: string, toolId: string) => Promise<void>,
) {
  const db = getDb();
  const tool = await findToolForAgent(db, organizationId, toolId);
  const audit = {
    organizationId,
    actorType: "agent" as const,
    actorId: agentId,
    actorLabel: agentName,
    targetType: "tool",
    targetId: tool?.id ?? null,
  };
  const metadata = { agentId, toolId: audit.targetId, ...formatRequestAuditMetadata(requestMetadata) };
  if (!tool) {
    await logBestEffortAgentAudit({
      ...audit,
      action: "credential.renewal_report_refused",
      metadata: { ...metadata, reason: "tool_not_found" },
    });
    throw new AppError("Tool not found.", 404);
  }

  const grant = await db.query.accessGrants.findFirst({
    columns: { status: true },
    where: and(
      eq(accessGrants.organizationId, organizationId),
      eq(accessGrants.agentId, agentId),
      eq(accessGrants.toolId, tool.id),
    ),
  });
  if (grant?.status !== "approved" || tool.credentialMode !== "shared") {
    await logBestEffortAgentAudit({
      ...audit,
      action: "credential.renewal_report_refused",
      metadata: {
        ...metadata,
        reason: grant?.status === "approved" ? "per_agent" : "grant_not_approved",
      },
    });
    throw new AppError("Reporting requires approved access to a shared tool.", 403);
  }

  // The audit record queues delivery. Never include a provider response or
  // change the credential, expiry, or grant in response to an agent report.
  await appendAuditLog({ ...audit, action: "credential.renewal_failed", metadata });
  try {
    await notify(organizationId, tool.id);
  } catch {
    // The scheduled job can retry from the audit entry.
  }
  return tool.id;
}

export async function getCredentialForAgent(
  organizationId: string,
  agentId: string,
  toolId: string,
  agentName: string,
  requestMetadata?: AgentRequestMetadata,
  view: "full" | "primary" | "guide" = "full",
) {
  const db = getDb();
  const tool = await findToolForAgent(db, organizationId, toolId);

  if (!tool) {
    await logBestEffortAgentAudit({
      organizationId,
      actorType: "agent",
      actorId: agentId,
      actorLabel: agentName,
      action: "credential.refused",
      targetType: "tool",
      targetId: toolId,
      metadata: {
        agentId,
        toolId,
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

  const resolvedToolId = tool.id;

  const grant = await db.query.accessGrants.findFirst({
    where: and(
      eq(accessGrants.organizationId, organizationId),
      eq(accessGrants.agentId, agentId),
      eq(accessGrants.toolId, resolvedToolId),
    ),
  });

  if (!grant || grant.status !== "approved") {
    let hint = "Request access first via POST /api/tools/{tool_id}/request with a reason.";
    let refusalReason = "grant_none";
    if (grant) {
      refusalReason = `grant_${grant.status}`;
      if (grant.status === "pending") {
        hint = "Your request is pending human review. Check status via GET /api/tools.";
      } else if (grant.status === "denied") {
        hint = "Your request was denied. Check GET /api/tools for the denial_reason. You can submit a new request with a different justification.";
      } else if (grant.status === "revoked") {
        hint = "Your access was revoked. Submit a new request via POST /api/tools/{tool_id}/request.";
      }
    }
    await logBestEffortAgentAudit({
      organizationId,
      actorType: "agent",
      actorId: agentId,
      actorLabel: agentName,
      action: "credential.refused",
      targetType: "tool",
      targetId: resolvedToolId,
      metadata: {
        agentId,
        toolId: resolvedToolId,
        toolName: tool.name,
        reason: refusalReason,
        ...formatRequestAuditMetadata(requestMetadata),
      },
    });
    throw new AppError("This tool has not been approved for the agent.", 403, hint);
  }

  const credentialEncrypted =
    tool.credentialMode === "shared"
      ? tool.credentialEncrypted
      : grant.credentialEncrypted;

  const visiblePasskeyRows = filterVisiblePasskeyRows(
    await queryToolPasskeysByToolSafe(db, organizationId, resolvedToolId),
    tool.credentialMode,
    agentId,
  );

  if (!credentialEncrypted && visiblePasskeyRows.length === 0) {
    await logBestEffortAgentAudit({
      organizationId,
      actorType: "agent",
      actorId: agentId,
      actorLabel: agentName,
      action: "credential.refused",
      targetType: "tool",
      targetId: resolvedToolId,
      metadata: {
        agentId,
        toolId: resolvedToolId,
        toolName: tool.name,
        reason:
          tool.authType === "passkey"
            ? "passkey_not_configured"
            : "credential_not_configured",
        ...formatRequestAuditMetadata(requestMetadata),
      },
    });
    if (tool.authType === "passkey") {
      throw new AppError(
        "No passkey is enrolled for this tool yet.",
        409,
        `Enroll a passkey via POST /api/tools/${resolvedToolId}/passkeys after WebAuthn creation.`,
      );
    }
    throw new AppError("Credential is not configured.", 500);
  }

  if (
    tool.credentialMode === "shared" &&
    tool.credentialExpiresAt &&
    tool.credentialExpiresAt.getTime() <= Date.now()
  ) {
    await logBestEffortAgentAudit({
      organizationId,
      actorType: "agent",
      actorId: agentId,
      actorLabel: agentName,
      action: "credential.refused",
      targetType: "tool",
      targetId: resolvedToolId,
      metadata: {
        agentId,
        toolId: resolvedToolId,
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

  // Apply the requested view before decryption. Keep full as the default
  // for existing browser integrations that install CDP credentials.
  const owner = tool.credentialMode === "per_agent" ? agentId : undefined;
  const passkeys = view === "full" && visiblePasskeyRows.length
    ? decryptPasskeysForAgent(visiblePasskeyRows)
    : undefined;
  const passkeyRefs = view !== "full" && visiblePasskeyRows.length
    ? visiblePasskeyRows.map(row => ({ id: row.id, rp_id: row.rpId }))
    : undefined;
  const first = visiblePasskeyRows[0];
  const credential = view === "guide"
    ? undefined
    : credentialEncrypted
      ? decryptSecret(credentialEncrypted, toolContext("credential", organizationId, resolvedToolId, owner))
      : JSON.stringify({
          auth_flow: "passkey",
          rp_id: first?.rpId ?? null,
          ...(first?.userName ? { username: first.userName } : {}),
        });
  const totpSecretEncrypted =
    tool.credentialMode === "shared"
      ? tool.totpSecretEncrypted
      : grant.totpSecretEncrypted;
  const otp = view === "full" && totpSecretEncrypted
    ? generateTotpSnapshot(decryptSecret(
        totpSecretEncrypted, toolContext("totp", organizationId, resolvedToolId, owner),
      ))
    : undefined;

  await appendAuditLog({
    organizationId,
    actorType: "agent",
    actorId: agentId,
    actorLabel: agentName,
    action: view === "guide" ? "tool.guide_read" : "credential.vended",
    targetType: "tool",
    targetId: resolvedToolId,
    metadata: {
      agentId,
      toolId: resolvedToolId,
      toolName: tool.name,
      ...(view === "full" ? {} : { view }),
      ...(passkeys ? { passkeyCount: passkeys.length } : {}),
      ...formatRequestAuditMetadata(requestMetadata),
    },
  });

  return {
    toolId: tool.id,
    configKey: tool.configKey,
    toolName: tool.name,
    authType: tool.authType,
    authMetadata: tool.authMetadata ?? null,
    credential,
    otp,
    passkeys,
    passkeyRefs,
    instructions: tool.instructions ?? "",
  };
}

export async function getOtpForAgent(
  organizationId: string,
  agentId: string,
  toolId: string,
  agentName: string,
  requestMetadata?: AgentRequestMetadata,
) {
  const db = getDb();
  const tool = await findToolForAgent(db, organizationId, toolId);

  if (!tool) {
    await logBestEffortAgentAudit({
      organizationId,
      actorType: "agent",
      actorId: agentId,
      actorLabel: agentName,
      action: "otp.refused",
      targetType: "tool",
      targetId: toolId,
      metadata: {
        agentId,
        toolId,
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

  const resolvedToolId = tool.id;

  const grant = await db.query.accessGrants.findFirst({
    where: and(
      eq(accessGrants.organizationId, organizationId),
      eq(accessGrants.agentId, agentId),
      eq(accessGrants.toolId, resolvedToolId),
    ),
  });

  if (!grant || grant.status !== "approved") {
    let hint = "Request access first via POST /api/tools/{tool_id}/request with a reason.";
    let refusalReason = "grant_none";
    if (grant) {
      refusalReason = `grant_${grant.status}`;
      if (grant.status === "pending") {
        hint = "Your request is pending human review. Check status via GET /api/tools.";
      } else if (grant.status === "denied") {
        hint = "Your request was denied. Check GET /api/tools for the denial_reason. You can submit a new request with a different justification.";
      } else if (grant.status === "revoked") {
        hint = "Your access was revoked. Submit a new request via POST /api/tools/{tool_id}/request.";
      }
    }
    await logBestEffortAgentAudit({
      organizationId,
      actorType: "agent",
      actorId: agentId,
      actorLabel: agentName,
      action: "otp.refused",
      targetType: "tool",
      targetId: resolvedToolId,
      metadata: {
        agentId,
        toolId: resolvedToolId,
        toolName: tool.name,
        reason: refusalReason,
        ...formatRequestAuditMetadata(requestMetadata),
      },
    });
    throw new AppError("This tool has not been approved for the agent.", 403, hint);
  }

  if (
    tool.credentialMode === "shared" &&
    tool.credentialExpiresAt &&
    tool.credentialExpiresAt.getTime() <= Date.now()
  ) {
    await logBestEffortAgentAudit({
      organizationId,
      actorType: "agent",
      actorId: agentId,
      actorLabel: agentName,
      action: "otp.refused",
      targetType: "tool",
      targetId: resolvedToolId,
      metadata: {
        agentId,
        toolId: resolvedToolId,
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

  const totpSecretEncrypted =
    tool.credentialMode === "shared"
      ? tool.totpSecretEncrypted
      : grant.totpSecretEncrypted;

  if (!totpSecretEncrypted) {
    await logBestEffortAgentAudit({
      organizationId,
      actorType: "agent",
      actorId: agentId,
      actorLabel: agentName,
      action: "otp.refused",
      targetType: "tool",
      targetId: resolvedToolId,
      metadata: {
        agentId,
        toolId: resolvedToolId,
        toolName: tool.name,
        reason: "totp_not_configured",
        ...formatRequestAuditMetadata(requestMetadata),
      },
    });
    throw new AppError(
      "TOTP is not configured for this tool.",
      404,
      "Ask an admin to configure a TOTP secret for this tool in the AgentKey dashboard.",
    );
  }

  const owner = tool.credentialMode === "per_agent" ? agentId : undefined;
  const otp = generateTotpSnapshot(decryptSecret(
    totpSecretEncrypted, toolContext("totp", organizationId, resolvedToolId, owner),
  ));

  await appendAuditLog({
    organizationId,
    actorType: "agent",
    actorId: agentId,
    actorLabel: agentName,
    action: "otp.vended",
    targetType: "tool",
    targetId: resolvedToolId,
    metadata: {
      agentId,
      toolId: resolvedToolId,
      toolName: tool.name,
      ...formatRequestAuditMetadata(requestMetadata),
    },
  });

  return {
    toolId: tool.id,
    configKey: tool.configKey,
    toolName: tool.name,
    otp,
  };
}

export async function suggestTool(
  organizationId: string,
  agentId: string,
  input: {
    name: string;
    url?: string;
    reason: string;
  },
  agentName: string,
  appOrigin?: string,
  requestMetadata?: AgentRequestMetadata,
) {
  const result = await createToolSuggestion({
    organizationId,
    agentId,
    agentName,
    name: input.name,
    url: input.url,
    reason: input.reason,
    caller: requestMetadata?.caller ?? null,
  });

  if (
    result.outcome === "suggested" &&
    !result.existing &&
    appOrigin
  ) {
    try {
      await notifyToolSuggestionCreated({
        organizationId,
        agentId,
        agentName,
        suggestionId: result.suggestionId,
        toolName: input.name,
        toolUrl: input.url,
        reason: input.reason,
        requestedAt: result.requestedAt,
        appOrigin,
      });
    } catch {
      console.error("Failed to notify tool suggestion destinations");
    }
  }

  return result;
}

export async function suggestToolInstruction(
  organizationId: string,
  agentId: string,
  toolId: string,
  input: {
    learned: string;
    why: string;
  },
  agentName: string,
  appOrigin?: string,
  requestMetadata?: AgentRequestMetadata,
) {
  const tool = await findToolForAgent(getDb(), organizationId, toolId);

  if (!tool) {
    await logBestEffortAgentAudit({
      organizationId,
      actorType: "agent",
      actorId: agentId,
      actorLabel: agentName,
      action: "tool_instruction_suggestion.rejected",
      targetType: "tool",
      targetId: toolId,
      metadata: {
        agentId,
        toolId,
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

  const resolvedToolId = tool.id;

  let result;
  try {
    result = await createToolInstructionSuggestion({
      organizationId,
      agentId,
      agentName,
      toolId: resolvedToolId,
      learned: input.learned,
      why: input.why,
      caller: requestMetadata?.caller ?? null,
    });
  } catch (error) {
    if (error instanceof AppError && error.status === 403) {
      await logBestEffortAgentAudit({
        organizationId,
        actorType: "agent",
        actorId: agentId,
        actorLabel: agentName,
        action: "tool_instruction_suggestion.rejected",
        targetType: "tool",
        targetId: resolvedToolId,
        metadata: {
          agentId,
          toolId: resolvedToolId,
          toolName: tool.name,
          reason: "grant_not_approved",
          ...formatRequestAuditMetadata(requestMetadata),
        },
      });
    }
    throw error;
  }

  if (result.outcome === "dismissed") {
    await logBestEffortAgentAudit({
      organizationId,
      actorType: "agent",
      actorId: agentId,
      actorLabel: agentName,
      action: "tool_instruction_suggestion.rejected",
      targetType: "tool_instruction_suggestion",
      targetId: result.suggestionId,
      metadata: {
        agentId,
        toolId: resolvedToolId,
        toolName: tool.name,
        reason: "dismissed_for_version",
        ...formatRequestAuditMetadata(requestMetadata),
      },
    });
  }

  if (result.outcome === "suggested" && !result.existing && appOrigin) {
    try {
      await notifyInstructionSuggestionCreated({
        organizationId,
        agentId,
        agentName,
        suggestionId: result.suggestionId,
        toolId: resolvedToolId,
        toolName: tool.name,
        learned: input.learned,
        requestedAt: result.requestedAt,
        appOrigin,
      });
    } catch {
      console.error("Failed to notify instruction suggestion destinations");
    }
  }

  return result;
}
