import { and, asc, count, desc, eq, gte, inArray, notInArray, sql } from "drizzle-orm";
import type { z } from "zod";

import {
  generateAgentApiKey,
  generateStewardApiKey,
  getApiKeyPrefix,
  hashAgentApiKey,
} from "@/lib/agent-keys";
import { appendAuditLog } from "@/lib/audit";
import { toAccessGrantResponse } from "@/lib/core/grants";
import { getDb } from "@/lib/db/client";
import {
  accessGrants,
  agentKeys,
  agents,
  auditLog,
  stewardKeys,
  tools,
  type StewardScope,
} from "@/lib/db/schema";
import { AppError } from "@/lib/http";
import {
  approveRequest,
  assignToolToAgent,
  denyRequest,
  listPendingRequests,
} from "@/lib/services/admin";
import { getNotificationSettings } from "@/lib/services/notifications";
import { dismissToolInstructionSuggestion } from "@/lib/services/tool-instructions";
import { dismissToolSuggestion } from "@/lib/services/tool-suggestions";
import type { batchInboxOperationSchema } from "@/lib/validation";

type Actor = {
  actorId: string;
  actorEmail: string;
  actorType?: "human" | "steward";
};

export type StewardKeySummary = {
  id: string;
  name: string;
  keyPrefix: string;
  scopes: StewardScope[];
  status: "active" | "revoked";
  lastUsedAt: Date | null;
  revokedAt: Date | null;
  createdByEmail: string;
  createdAt: Date;
};

export type AgentSubKeySummary = {
  id: string;
  agentId: string;
  label: string;
  keyPrefix: string;
  status: "active" | "revoked";
  lastUsedAt: Date | null;
  revokedAt: Date | null;
  createdByEmail: string;
  createdAt: Date;
};

function toStewardKeySummary(
  row: typeof stewardKeys.$inferSelect,
): StewardKeySummary {
  return {
    id: row.id,
    name: row.name,
    keyPrefix: row.keyPrefix,
    scopes: Array.isArray(row.scopes) ? row.scopes : [],
    status: row.status,
    lastUsedAt: row.lastUsedAt ?? null,
    revokedAt: row.revokedAt ?? null,
    createdByEmail: row.createdByEmail,
    createdAt: row.createdAt,
  };
}

function toAgentSubKeySummary(
  row: typeof agentKeys.$inferSelect,
): AgentSubKeySummary {
  return {
    id: row.id,
    agentId: row.agentId,
    label: row.label,
    keyPrefix: row.keyPrefix,
    status: row.status,
    lastUsedAt: row.lastUsedAt ?? null,
    revokedAt: row.revokedAt ?? null,
    createdByEmail: row.createdByEmail,
    createdAt: row.createdAt,
  };
}

export async function listStewardKeys(organizationId: string) {
  const db = getDb();
  const rows = await db.query.stewardKeys.findMany({
    where: eq(stewardKeys.organizationId, organizationId),
    orderBy: desc(stewardKeys.createdAt),
  });

  return rows.map(toStewardKeySummary);
}

export async function createStewardKey(
  organizationId: string,
  input: { name: string; scopes: StewardScope[] },
  actor: Actor,
) {
  const db = getDb();
  const apiKey = generateStewardApiKey();
  const keyHash = hashAgentApiKey(apiKey);
  const keyPrefix = getApiKeyPrefix(apiKey);
  const dedupedScopes = [...new Set(input.scopes)];

  const [created] = await db
    .insert(stewardKeys)
    .values({
      organizationId,
      name: input.name.trim(),
      keyPrefix,
      keyHash,
      scopes: dedupedScopes,
      status: "active",
      createdByUserId: actor.actorId,
      createdByEmail: actor.actorEmail,
    })
    .returning();

  await appendAuditLog({
    organizationId,
    actorType: actor.actorType ?? "human",
    actorId: actor.actorId,
    actorLabel: actor.actorEmail,
    action: "steward_key.created",
    targetType: "steward_key",
    targetId: created.id,
    metadata: {
      name: created.name,
      keyPrefix: created.keyPrefix,
      scopes: dedupedScopes,
    },
  });

  return {
    stewardKey: toStewardKeySummary(created),
    apiKey,
  };
}

export async function revokeStewardKey(
  organizationId: string,
  keyId: string,
  actor: Actor,
) {
  const db = getDb();
  const now = new Date();
  const [updated] = await db
    .update(stewardKeys)
    .set({
      status: "revoked",
      revokedAt: now,
      updatedAt: now,
    })
    .where(
      and(
        eq(stewardKeys.id, keyId),
        eq(stewardKeys.organizationId, organizationId),
      ),
    )
    .returning();

  if (!updated) {
    throw new AppError("Steward key not found.", 404);
  }

  await appendAuditLog({
    organizationId,
    actorType: actor.actorType ?? "human",
    actorId: actor.actorId,
    actorLabel: actor.actorEmail,
    action: "steward_key.revoked",
    targetType: "steward_key",
    targetId: updated.id,
    metadata: {
      name: updated.name,
      keyPrefix: updated.keyPrefix,
    },
  });

  return toStewardKeySummary(updated);
}

export async function listAgentSubKeys(
  organizationId: string,
  agentId: string,
) {
  const db = getDb();
  const agent = await db.query.agents.findFirst({
    where: and(
      eq(agents.id, agentId),
      eq(agents.organizationId, organizationId),
    ),
  });

  if (!agent) {
    throw new AppError("Agent not found.", 404);
  }

  const rows = await db.query.agentKeys.findMany({
    where: and(
      eq(agentKeys.organizationId, organizationId),
      eq(agentKeys.agentId, agentId),
    ),
    orderBy: desc(agentKeys.createdAt),
  });

  return rows.map(toAgentSubKeySummary);
}

export async function createAgentSubKey(
  organizationId: string,
  agentId: string,
  input: { label: string },
  actor: Actor,
) {
  const db = getDb();
  const agent = await db.query.agents.findFirst({
    where: and(
      eq(agents.id, agentId),
      eq(agents.organizationId, organizationId),
    ),
  });

  if (!agent) {
    throw new AppError("Agent not found.", 404);
  }

  if (agent.status !== "active") {
    throw new AppError("Suspended agents cannot mint sub-keys.", 409);
  }

  const apiKey = generateAgentApiKey();
  const keyHash = hashAgentApiKey(apiKey);
  const keyPrefix = getApiKeyPrefix(apiKey);

  const [created] = await db
    .insert(agentKeys)
    .values({
      organizationId,
      agentId,
      label: input.label.trim(),
      keyPrefix,
      keyHash,
      status: "active",
      createdByUserId: actor.actorId,
      createdByEmail: actor.actorEmail,
    })
    .returning();

  await appendAuditLog({
    organizationId,
    actorType: actor.actorType ?? "human",
    actorId: actor.actorId,
    actorLabel: actor.actorEmail,
    action: "agent.sub_key_created",
    targetType: "agent_key",
    targetId: created.id,
    metadata: {
      agentId,
      agentName: agent.name,
      label: created.label,
      keyPrefix: created.keyPrefix,
    },
  });

  return {
    subKey: toAgentSubKeySummary(created),
    apiKey,
  };
}

export async function revokeAgentSubKey(
  organizationId: string,
  agentId: string,
  keyId: string,
  actor: Actor,
) {
  const db = getDb();
  const now = new Date();
  const [updated] = await db
    .update(agentKeys)
    .set({
      status: "revoked",
      revokedAt: now,
      updatedAt: now,
    })
    .where(
      and(
        eq(agentKeys.id, keyId),
        eq(agentKeys.agentId, agentId),
        eq(agentKeys.organizationId, organizationId),
      ),
    )
    .returning();

  if (!updated) {
    throw new AppError("Agent sub-key not found.", 404);
  }

  await appendAuditLog({
    organizationId,
    actorType: actor.actorType ?? "human",
    actorId: actor.actorId,
    actorLabel: actor.actorEmail,
    action: "agent.sub_key_revoked",
    targetType: "agent_key",
    targetId: updated.id,
    metadata: {
      agentId,
      label: updated.label,
      keyPrefix: updated.keyPrefix,
    },
  });

  return toAgentSubKeySummary(updated);
}

export type BatchInboxOperation = z.infer<typeof batchInboxOperationSchema>;

export async function executeBatchInboxOperations(
  organizationId: string,
  operations: BatchInboxOperation[],
  actor: Actor,
) {
  const results: Array<{
    index: number;
    action: BatchInboxOperation["action"];
    ok: boolean;
    result?: unknown;
    error?: string;
    status?: number;
  }> = [];

  for (const [index, op] of operations.entries()) {
    try {
      if (op.action === "approve_request") {
        const updated = await approveRequest(
          organizationId,
          op.requestId,
          op.credential,
          actor,
          { totpSecret: op.totpSecret },
        );
        results.push({
          index,
          action: op.action,
          ok: true,
          result: toAccessGrantResponse(updated),
        });
      } else if (op.action === "deny_request") {
        const updated = await denyRequest(
          organizationId,
          op.requestId,
          op.reason,
          actor,
        );
        results.push({
          index,
          action: op.action,
          ok: true,
          result: toAccessGrantResponse(updated),
        });
      } else if (op.action === "dismiss_tool_suggestion") {
        const updated = await dismissToolSuggestion(
          organizationId,
          op.suggestionId,
          actor,
        );
        results.push({ index, action: op.action, ok: true, result: updated });
      } else if (op.action === "dismiss_instruction_suggestion") {
        const updated = await dismissToolInstructionSuggestion(
          organizationId,
          op.suggestionId,
          op.reason,
          actor,
        );
        results.push({ index, action: op.action, ok: true, result: updated });
      } else if (op.action === "assign_tool") {
        const grant = await assignToolToAgent(
          organizationId,
          op.agentId,
          {
            toolId: op.toolId,
            credential: op.credential,
            totpSecret: op.totpSecret,
          },
          actor,
        );
        results.push({
          index,
          action: op.action,
          ok: true,
          result: toAccessGrantResponse(grant),
        });
      }
    } catch (error) {
      results.push({
        index,
        action: op.action,
        ok: false,
        error: error instanceof Error ? error.message : "Operation failed.",
        status: error instanceof AppError ? error.status : 500,
      });
    }
  }

  return {
    total: operations.length,
    succeeded: results.filter((r) => r.ok).length,
    failed: results.filter((r) => !r.ok).length,
    results,
  };
}

export async function getStewardRadarSnapshot(
  organizationId: string,
  options?: { hours?: number; defaultAgentId?: string },
) {
  const db = getDb();
  const hours = Math.max(1, Math.min(720, options?.hours ?? 24));
  const now = Date.now();
  const sinceDate = new Date(now - hours * 3600 * 1000);
  const sevenDaysAgo = new Date(now - 7 * 24 * 3600 * 1000);
  const warnWindowMs = 14 * 24 * 3600 * 1000;

  const [
    pendingInbox,
    nonRoutineAuditEvents,
    vendAndRefusalRows,
    toolRows,
    sevenDayVendRows,
    defaultAgentGrants,
    notificationSettings,
  ] = await Promise.all([
    listPendingRequests(organizationId),
    db.query.auditLog.findMany({
      where: and(
        eq(auditLog.organizationId, organizationId),
        gte(auditLog.createdAt, sinceDate),
        notInArray(auditLog.action, ["credential.vended", "otp.vended"]),
      ),
      orderBy: desc(auditLog.createdAt),
      limit: 200,
    }),
    db
      .select({
        toolName: sql<string | null>`json_extract(${auditLog.metadata}, '$.toolName')`,
        caller: sql<string>`coalesce(json_extract(${auditLog.metadata}, '$.caller'), '(unattributed)')`,
        action: auditLog.action,
        cnt: count(),
      })
      .from(auditLog)
      .where(
        and(
          eq(auditLog.organizationId, organizationId),
          gte(auditLog.createdAt, sinceDate),
          inArray(auditLog.action, [
            "credential.vended",
            "otp.vended",
            "credential.refused",
            "otp.refused",
          ]),
        ),
      )
      .groupBy(
        sql`json_extract(${auditLog.metadata}, '$.toolName')`,
        sql`coalesce(json_extract(${auditLog.metadata}, '$.caller'), '(unattributed)')`,
        auditLog.action,
      )
      .orderBy(desc(count())),
    db.query.tools.findMany({
      where: eq(tools.organizationId, organizationId),
      orderBy: asc(tools.name),
    }),
    db
      .select({
        toolId: auditLog.targetId,
        vends7d: count(),
      })
      .from(auditLog)
      .where(
        and(
          eq(auditLog.organizationId, organizationId),
          eq(auditLog.action, "credential.vended"),
          gte(auditLog.createdAt, sevenDaysAgo),
        ),
      )
      .groupBy(auditLog.targetId),
    options?.defaultAgentId
      ? db.query.accessGrants.findMany({
          where: and(
            eq(accessGrants.organizationId, organizationId),
            eq(accessGrants.agentId, options.defaultAgentId),
          ),
        })
      : Promise.resolve([]),
    getNotificationSettings(organizationId),
  ]);

  const vends7dByTool = new Map<string, number>();
  for (const row of sevenDayVendRows) {
    if (row.toolId) {
      vends7dByTool.set(row.toolId, Number(row.vends7d));
    }
  }

  const defaultGrantByTool = new Map(
    defaultAgentGrants.map((g) => [g.toolId, g.status]),
  );

  const catalogWarnings: Array<Record<string, unknown>> = [];
  for (const tool of toolRows) {
    if (tool.credentialMode === "shared" && !tool.credentialEncrypted) {
      catalogWarnings.push({
        toolId: tool.id,
        toolName: tool.name,
        issue: "missing_shared_credential",
      });
    }
    if (tool.credentialExpiresAt) {
      const expMs = tool.credentialExpiresAt.getTime();
      if (expMs <= now) {
        catalogWarnings.push({
          toolId: tool.id,
          toolName: tool.name,
          issue: "credential_expired",
          expiresAt: tool.credentialExpiresAt.toISOString(),
        });
      } else if (expMs <= now + warnWindowMs) {
        catalogWarnings.push({
          toolId: tool.id,
          toolName: tool.name,
          issue: "credential_expiring_soon",
          expiresAt: tool.credentialExpiresAt.toISOString(),
        });
      }
    }
    const vends7d = vends7dByTool.get(tool.id) ?? 0;
    if (vends7d > 0 && !(tool.instructions ?? "").trim()) {
      catalogWarnings.push({
        toolId: tool.id,
        toolName: tool.name,
        issue: "vended_tool_missing_usage_guide",
        vends7d,
      });
    }
    if (options?.defaultAgentId) {
      const grantStatus = defaultGrantByTool.get(tool.id) ?? "none";
      if (grantStatus !== "approved") {
        catalogWarnings.push({
          toolId: tool.id,
          toolName: tool.name,
          issue: `default_agent_access_${grantStatus}`,
        });
      }
    }
  }

  return {
    generatedAt: new Date(now).toISOString(),
    windowHours: hours,
    sinceIso: sinceDate.toISOString(),
    pendingAccessGrants: pendingInbox.filter((i) => i.kind === "access_request"),
    pendingToolSuggestions: pendingInbox.filter(
      (i) => i.kind === "tool_suggestion",
    ),
    pendingInstructionSuggestions: pendingInbox.filter(
      (i) => i.kind === "instruction_suggestion",
    ),
    recentNonRoutineAuditEvents: nonRoutineAuditEvents,
    vendAndRefusalSummary: vendAndRefusalRows.map((r) => ({
      tool_name: r.toolName,
      caller: r.caller,
      action: r.action,
      cnt: Number(r.cnt),
    })),
    catalogWarnings,
    notificationHealth: {
      stewardManaged: notificationSettings.stewardManaged,
      slackConfigured: notificationSettings.slackConfigured,
      lastSlackDeliveryStatus: notificationSettings.lastSlackDeliveryStatus,
      lastSlackError: notificationSettings.lastSlackError,
      discordConfigured: notificationSettings.discordConfigured,
      lastDiscordDeliveryStatus: notificationSettings.lastDiscordDeliveryStatus,
      lastDiscordError: notificationSettings.lastDiscordError,
    },
  };
}
