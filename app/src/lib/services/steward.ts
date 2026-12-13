import { and, asc, count, desc, eq, gte, inArray, lt, notInArray, sql } from "drizzle-orm";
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
import { queryToolPasskeysForOrgSafe } from "@/lib/services/passkeys";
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
        error: error instanceof AppError ? error.message : "Operation failed.",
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

export const VEND_ANOMALY_WINDOW_MIN_COUNT = 250;
export const VEND_ANOMALY_LAST_HOUR_MIN_COUNT = 60;
export const VEND_ANOMALY_SPIKE_MULTIPLIER = 5;
export const VEND_ANOMALY_BASELINE_DAYS = 7;

const VEND_ACTIONS = [
  "credential.vended",
  "otp.vended",
  "passkey.vended",
  "passkey.asserted",
] as const;
type VendAction = (typeof VEND_ACTIONS)[number];

export type VendSummaryInputRow = {
  toolId?: string | null;
  toolName: string | null;
  caller: string;
  action: string;
  cnt: number;
  lastVendedAt?: number | string | Date | null;
  vendsLast1h?: number | null;
};

export type VendBaselineInputRow = {
  toolKey: string;
  caller: string;
  action: string;
  cnt: number;
};

export type VendAnomalyTrigger = "window_spike" | "last_hour_spike";

export type VendAnomaly = {
  toolId: string | null;
  toolName: string | null;
  caller: string;
  action: VendAction;
  windowCount: number;
  vendsLast1h: number;
  lastVendedAt: string | null;
  baselineCount7d: number;
  baselineDailyAvg: number;
  baselineWindowExpected: number;
  windowMultiplier: number | null;
  lastHourMultiplier: number | null;
  triggers: VendAnomalyTrigger[];
  active: boolean;
};

function isVendAction(action: string): action is VendAction {
  return (
    action === "credential.vended" ||
    action === "otp.vended" ||
    action === "passkey.vended" ||
    action === "passkey.asserted"
  );
}

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

function toTimestampMs(
  value: number | string | Date | null | undefined,
): number | null {
  if (value === null || value === undefined) {
    return null;
  }
  if (value instanceof Date) {
    const ms = value.getTime();
    return Number.isFinite(ms) ? ms : null;
  }
  const ms =
    typeof value === "number"
      ? value
      : /^\d+$/.test(value.trim())
        ? Number(value.trim())
        : Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}

function toIsoTimestamp(
  value: number | string | Date | null | undefined,
): string | null {
  const ms = toTimestampMs(value);
  return ms === null ? null : new Date(ms).toISOString();
}

function vendSeriesKey(toolKey: string, caller: string, action: string): string {
  return `${toolKey}\0${caller}\0${action}`;
}

/**
 * Flags `(tool, caller, action)` vend series that exceed both an absolute count
 * floor (`>= 250` in the requested window or `>= 60` in the last hour) and a
 * `>= 5x` multiplier over their disjoint prior 7-day baseline rate (or have no
 * prior baseline activity at all).
 */
export function detectVendAnomalies(
  currentRows: VendSummaryInputRow[],
  baselineRows: VendBaselineInputRow[],
  windowHours: number,
): VendAnomaly[] {
  const safeWindowHours = Math.max(1, Math.min(720, windowHours));
  const baselineHours = VEND_ANOMALY_BASELINE_DAYS * 24;

  const baselineByKey = new Map<string, number>();
  for (const row of baselineRows) {
    if (!isVendAction(row.action)) {
      continue;
    }
    const key = vendSeriesKey(row.toolKey, row.caller, row.action);
    baselineByKey.set(key, (baselineByKey.get(key) ?? 0) + Number(row.cnt));
  }

  // Merge rows sharing the same toolId (for example across a mid-window rename).
  const merged = new Map<
    string,
    {
      toolId: string | null;
      toolName: string | null;
      caller: string;
      action: VendAction;
      windowCount: number;
      vendsLast1h: number;
      lastVendedMs: number | null;
    }
  >();

  for (const row of currentRows) {
    if (!isVendAction(row.action)) {
      continue;
    }
    const toolKey = row.toolId ?? row.toolName ?? "";
    const key = vendSeriesKey(toolKey, row.caller, row.action);
    const rowMs = toTimestampMs(row.lastVendedAt);
    const existing = merged.get(key);
    if (!existing) {
      merged.set(key, {
        toolId: row.toolId ?? null,
        toolName: row.toolName ?? null,
        caller: row.caller,
        action: row.action,
        windowCount: Number(row.cnt),
        vendsLast1h: Number(row.vendsLast1h ?? 0),
        lastVendedMs: rowMs,
      });
    } else {
      existing.windowCount += Number(row.cnt);
      existing.vendsLast1h += Number(row.vendsLast1h ?? 0);
      if (
        rowMs !== null &&
        (existing.lastVendedMs === null || rowMs >= existing.lastVendedMs)
      ) {
        existing.lastVendedMs = rowMs;
        if (row.toolName !== null) {
          existing.toolName = row.toolName;
        }
      }
    }
  }

  const anomalies: VendAnomaly[] = [];
  for (const [key, series] of merged.entries()) {
    const baselineCount7d = baselineByKey.get(key) ?? 0;
    const baselineHourlyAvg = baselineCount7d / baselineHours;
    const baselineWindowExpected = baselineHourlyAvg * safeWindowHours;

    const windowSpike =
      series.windowCount >= VEND_ANOMALY_WINDOW_MIN_COUNT &&
      (baselineWindowExpected === 0 ||
        series.windowCount >=
          baselineWindowExpected * VEND_ANOMALY_SPIKE_MULTIPLIER);
    const lastHourSpike =
      series.vendsLast1h >= VEND_ANOMALY_LAST_HOUR_MIN_COUNT &&
      (baselineHourlyAvg === 0 ||
        series.vendsLast1h >=
          baselineHourlyAvg * VEND_ANOMALY_SPIKE_MULTIPLIER);

    if (!windowSpike && !lastHourSpike) {
      continue;
    }

    const triggers: VendAnomalyTrigger[] = [];
    if (windowSpike) {
      triggers.push("window_spike");
    }
    if (lastHourSpike) {
      triggers.push("last_hour_spike");
    }

    anomalies.push({
      toolId: series.toolId,
      toolName: series.toolName,
      caller: series.caller,
      action: series.action,
      windowCount: series.windowCount,
      vendsLast1h: series.vendsLast1h,
      lastVendedAt:
        series.lastVendedMs === null
          ? null
          : new Date(series.lastVendedMs).toISOString(),
      baselineCount7d,
      baselineDailyAvg: round2(baselineCount7d / VEND_ANOMALY_BASELINE_DAYS),
      baselineWindowExpected: round2(baselineWindowExpected),
      windowMultiplier:
        baselineWindowExpected > 0
          ? round2(series.windowCount / baselineWindowExpected)
          : null,
      lastHourMultiplier:
        baselineHourlyAvg > 0
          ? round2(series.vendsLast1h / baselineHourlyAvg)
          : null,
      triggers,
      active: lastHourSpike,
    });
  }

  anomalies.sort((a, b) => {
    if (a.active !== b.active) {
      return a.active ? -1 : 1;
    }
    if (b.vendsLast1h !== a.vendsLast1h) {
      return b.vendsLast1h - a.vendsLast1h;
    }
    if (b.windowCount !== a.windowCount) {
      return b.windowCount - a.windowCount;
    }
    const nameCmp = (a.toolName ?? "").localeCompare(b.toolName ?? "");
    if (nameCmp !== 0) {
      return nameCmp;
    }
    return a.caller.localeCompare(b.caller);
  });

  return anomalies;
}

export async function getStewardRadarSnapshot(
  organizationId: string,
  options?: { hours?: number; defaultAgentId?: string },
) {
  const db = getDb();
  const hours = Math.max(1, Math.min(720, options?.hours ?? 24));
  const now = Date.now();
  const oneHourAgoMs = now - 3600 * 1000;
  const sinceDate = new Date(now - hours * 3600 * 1000);
  const sevenDaysAgo = new Date(now - 7 * 24 * 3600 * 1000);
  const baselineStart = new Date(
    sinceDate.getTime() - VEND_ANOMALY_BASELINE_DAYS * 24 * 3600 * 1000,
  );
  const warnWindowMs = 14 * 24 * 3600 * 1000;

  const [
    pendingInbox,
    nonRoutineAuditEvents,
    vendAndRefusalRows,
    baselineVendRows,
    toolRows,
    sevenDayVendRows,
    defaultAgentGrants,
    notificationSettings,
    passkeyRows,
  ] = await Promise.all([
    listPendingRequests(organizationId),
    db.query.auditLog.findMany({
      where: and(
        eq(auditLog.organizationId, organizationId),
        gte(auditLog.createdAt, sinceDate),
        notInArray(auditLog.action, [
          "credential.vended",
          "otp.vended",
          "passkey.vended",
          "passkey.asserted",
          "passkey.counter_synced",
        ]),
      ),
      orderBy: desc(auditLog.createdAt),
      limit: 200,
    }),
    db
      .select({
        toolId: auditLog.targetId,
        toolName: sql<string | null>`coalesce(json_extract(${auditLog.metadata}, '$.toolName'), json_extract(${auditLog.metadata}, '$.toolIdentifier'))`,
        caller: sql<string>`coalesce(json_extract(${auditLog.metadata}, '$.caller'), '(unattributed)')`,
        action: auditLog.action,
        cnt: count(),
        lastVendedAt: sql<number | string | Date | null>`max(${auditLog.createdAt})`,
        vendsLast1h: sql<number>`coalesce(sum(case when ${auditLog.createdAt} >= ${oneHourAgoMs} then 1 else 0 end), 0)`,
      })
      .from(auditLog)
      .where(
        and(
          eq(auditLog.organizationId, organizationId),
          gte(auditLog.createdAt, sinceDate),
          inArray(auditLog.action, [
            "credential.vended",
            "otp.vended",
            "passkey.vended",
            "passkey.asserted",
            "credential.refused",
            "otp.refused",
            "passkey.refused",
            "rate_limit.exceeded",
          ]),
        ),
      )
      .groupBy(
        auditLog.targetId,
        sql`coalesce(json_extract(${auditLog.metadata}, '$.toolName'), json_extract(${auditLog.metadata}, '$.toolIdentifier'))`,
        sql`coalesce(json_extract(${auditLog.metadata}, '$.caller'), '(unattributed)')`,
        auditLog.action,
      )
      .orderBy(desc(count())),
    db
      .select({
        toolKey: sql<string>`coalesce(${auditLog.targetId}, json_extract(${auditLog.metadata}, '$.toolName'), '')`,
        caller: sql<string>`coalesce(json_extract(${auditLog.metadata}, '$.caller'), '(unattributed)')`,
        action: auditLog.action,
        cnt: count(),
      })
      .from(auditLog)
      .where(
        and(
          eq(auditLog.organizationId, organizationId),
          gte(auditLog.createdAt, baselineStart),
          lt(auditLog.createdAt, sinceDate),
          inArray(auditLog.action, [...VEND_ACTIONS]),
        ),
      )
      .groupBy(
        sql`coalesce(${auditLog.targetId}, json_extract(${auditLog.metadata}, '$.toolName'), '')`,
        sql`coalesce(json_extract(${auditLog.metadata}, '$.caller'), '(unattributed)')`,
        auditLog.action,
      ),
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
    queryToolPasskeysForOrgSafe(db, organizationId),
  ]);

  const passkeyCountByTool = new Map<string, number>();
  for (const pk of passkeyRows) {
    passkeyCountByTool.set(
      pk.toolId,
      (passkeyCountByTool.get(pk.toolId) ?? 0) + 1,
    );
  }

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
    const passkeyCount = passkeyCountByTool.get(tool.id) ?? 0;
    if (tool.credentialMode === "shared" && !tool.credentialEncrypted) {
      if (tool.authType === "passkey") {
        if (passkeyCount === 0) {
          catalogWarnings.push({
            toolId: tool.id,
            toolName: tool.name,
            issue: "missing_shared_passkey",
          });
        }
      } else {
        catalogWarnings.push({
          toolId: tool.id,
          toolName: tool.name,
          issue: "missing_shared_credential",
        });
      }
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

  const vendAnomalies = detectVendAnomalies(
    vendAndRefusalRows.map((r) => ({
      toolId: r.toolId,
      toolName: r.toolName,
      caller: r.caller,
      action: r.action,
      cnt: Number(r.cnt),
      lastVendedAt: r.lastVendedAt,
      vendsLast1h: Number(r.vendsLast1h ?? 0),
    })),
    baselineVendRows.map((r) => ({
      toolKey: r.toolKey,
      caller: r.caller,
      action: r.action,
      cnt: Number(r.cnt),
    })),
    hours,
  );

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
      lastVendedAt: toIsoTimestamp(r.lastVendedAt),
      vendsLast1h: Number(r.vendsLast1h ?? 0),
    })),
    vendAnomalies,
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
