import {
  and,
  asc,
  count,
  desc,
  eq,
  gte,
  inArray,
  isNull,
  lte,
  or,
  sql,
} from "drizzle-orm";
import { cache } from "react";

import {
  generateAgentApiKey,
  hashAgentApiKey,
} from "@/lib/agent-keys";
import { appendAuditLog } from "@/lib/audit";
import { assertApprovalInput } from "@/lib/core/grants";
import {
  diffToolCatalog,
  formatToolCatalog,
  getUniqueToolConfigKey,
  parseToolCatalogDocument,
  type ExistingToolConfigSnapshot,
  type ToolCatalogFormat,
} from "@/lib/core/tool-config";
import { decryptSecret, encryptSecret, toolContext } from "@/lib/crypto";
import { getOrganizationOnboardingState } from "@/lib/dashboard-onboarding";
import { getDb, runDbMutation, type DbScope } from "@/lib/db/client";
import {
  accessGrants,
  agents,
  auditLog,
  organizations,
  toolInstructionSuggestions,
  toolSuggestions,
  toolInstructionVersions,
  tools,
  type AccessGrantStatus,
  type ToolCredentialMode,
} from "@/lib/db/schema";
import { AppError } from "@/lib/http";
import {
  createAgentCatalogItem,
  type AgentCatalogItem,
  type AgentCatalogPendingToolSummary,
  type AgentRecentActivityEvent,
} from "@/lib/agent-catalog";
import type {
  ToolCatalogItem,
  ToolHealthStatus,
  ToolPendingAgentSummary,
} from "@/lib/tool-catalog";
import { normalizeToolUrl } from "@/lib/tool-branding";
import {
  createToolInstructionVersion,
  getPendingToolInstructionSuggestionById,
  listPendingToolInstructionSuggestions,
} from "@/lib/services/tool-instructions";
import {
  getToolSuggestionById,
  listPendingToolSuggestions,
  resolveMatchingToolSuggestionsForTool,
} from "@/lib/services/tool-suggestions";
import {
  queryToolPasskeysByToolSafe,
  queryToolPasskeysForOrgSafe,
} from "@/lib/services/passkeys";
import {
  extractLoginCredentialFields,
  normalizeTotpSecretForStorage,
} from "@/lib/totp";
import { generateTotpSnapshot } from "@/lib/totp-server";

type Actor = {
  actorId: string;
  actorEmail: string;
  actorType?: "human" | "steward";
};
type DbExecutor = DbScope;

function resolveActorType(actor: Actor): "human" | "steward" {
  return actor.actorType ?? "human";
}

const ACCESS_HISTORY_ACTIONS = [
  "grant.requested",
  "grant.request_rejected",
  "grant.assigned",
  "grant.approved",
  "grant.denied",
  "grant.revoked",
  "credential.vended",
  "credential.refused",
  "otp.vended",
  "otp.refused",
  "passkey.vended",
  "passkey.refused",
  "passkey.enrolled",
  "passkey.asserted",
] as const;
const STALE_ROTATION_DAYS = 90;
const EXPIRY_WARNING_MS = 14 * 24 * 60 * 60 * 1000;

type ToolAccessSummary = {
  toolId: string;
  toolName: string;
};

type AgentAccessEvent = {
  id: string;
  action: (typeof ACCESS_HISTORY_ACTIONS)[number];
  createdAt: Date;
  toolId: string | null;
  toolName: string | null;
};

export type RecentToolActivityEvent = {
  id: string;
  action: string;
  createdAt: Date;
  actorLabel: string;
};

type AgentAccessLists = {
  granted: string[];
  pending: string[];
  grantedTools: ToolAccessSummary[];
  pendingTools: AgentCatalogPendingToolSummary[];
};

type AgentSummary = {
  agentId: string;
  agentName: string;
};

type ToolAccessLists = {
  approved: number;
  pending: number;
  approvedAgentList: AgentSummary[];
  pendingAgentList: ToolPendingAgentSummary[];
};

export type PendingAccessRequestItem = {
  kind: "access_request";
  id: string;
  agentId: string;
  agentName: string;
  agentDescription: string;
  toolId: string;
  toolName: string;
  toolAuthType?: typeof tools.$inferSelect.authType;
  toolCredentialMode: "shared" | "per_agent";
  reason: string | null;
  requestedAt: Date;
};

export type PendingAdminRequestItem =
  | PendingAccessRequestItem
  | Awaited<ReturnType<typeof listPendingToolInstructionSuggestions>>[number]
  | Awaited<ReturnType<typeof listPendingToolSuggestions>>[number];

type ToolHealthInput = Pick<
  typeof tools.$inferSelect,
  | "credentialMode"
  | "credentialEncrypted"
  | "credentialLastRotatedAt"
  | "credentialExpiresAt"
> & {
  authType?: typeof tools.$inferSelect.authType | null;
  rotationPolicy?: typeof tools.$inferSelect.rotationPolicy | null;
  passkeyCount?: number;
};

function getDaysSince(date: Date, now: Date) {
  return Math.floor((now.getTime() - date.getTime()) / (24 * 60 * 60 * 1000));
}

export function getToolHealthStatus(
  tool: ToolHealthInput,
  now = new Date(),
): ToolHealthStatus {
  if (tool.credentialMode === "per_agent") {
    return "healthy";
  }

  const hasPasskey = (tool.passkeyCount ?? 0) > 0;
  if (!tool.credentialEncrypted && !(tool.authType === "passkey" && hasPasskey)) {
    return "action_needed";
  }

  if (tool.credentialExpiresAt) {
    const remaining = tool.credentialExpiresAt.getTime() - now.getTime();

    if (remaining <= 0) {
      return "action_needed";
    }

    if (remaining <= EXPIRY_WARNING_MS) {
      return "attention";
    }
  }

  if (
    tool.rotationPolicy !== "non_expiring" &&
    tool.credentialLastRotatedAt &&
    getDaysSince(tool.credentialLastRotatedAt, now) > STALE_ROTATION_DAYS
  ) {
    return "attention";
  }

  return "healthy";
}

function toToolCatalogItem(
  tool: typeof tools.$inferSelect,
  summary?: ToolAccessLists,
  passkeyCount = 0,
): ToolCatalogItem {
  return {
    id: tool.id,
    configKey: tool.configKey,
    name: tool.name,
    description: tool.description,
    url: tool.url,
    authType: tool.authType,
    rotationPolicy: tool.rotationPolicy ?? "periodic",
    authMetadata: tool.authMetadata ?? null,
    credentialMode: tool.credentialMode,
    credentialConfigured: Boolean(tool.credentialEncrypted),
    totpConfigured: Boolean(tool.totpSecretEncrypted),
    passkeyConfigured: passkeyCount > 0,
    passkeyCount,
    instructions: tool.instructions,
    currentInstructionVersionId: tool.currentInstructionVersionId,
    credentialLastRotatedAt: tool.credentialLastRotatedAt,
    credentialExpiresAt: tool.credentialExpiresAt,
    healthStatus: getToolHealthStatus({ ...tool, passkeyCount }),
    approvedAgents: summary?.approved ?? 0,
    pendingAgents: summary?.pending ?? 0,
    approvedAgentList: summary?.approvedAgentList ?? [],
    pendingAgentList: summary?.pendingAgentList ?? [],
  };
}

function getAgentIdsFilter(agentIds: string[]) {
  return sql`json_extract(${auditLog.metadata}, '$.agentId') in (${sql.join(
    agentIds.map((agentId) => sql`${agentId}`),
    sql`, `,
  )})`;
}

export function summarizeAgentGrantRows(
  grantRows: Array<{
    agentId: string;
    requestId: string;
    status: AccessGrantStatus;
    toolId: string;
    toolName: string;
    toolCredentialMode: ToolCredentialMode;
  }>,
) {
  const grantsByAgent = new Map<string, AgentAccessLists>();

  for (const grant of grantRows) {
    const bucket = grantsByAgent.get(grant.agentId) ?? {
      granted: [],
      pending: [],
      grantedTools: [],
      pendingTools: [],
    };

    if (grant.status === "approved") {
      bucket.granted.push(grant.toolName);
      bucket.grantedTools.push({
        toolId: grant.toolId,
        toolName: grant.toolName,
      });
    }

    if (grant.status === "pending") {
      bucket.pending.push(grant.toolName);
      bucket.pendingTools.push({
        requestId: grant.requestId,
        toolId: grant.toolId,
        toolName: grant.toolName,
        toolCredentialMode: grant.toolCredentialMode,
      });
    }

    grantsByAgent.set(grant.agentId, bucket);
  }

  return grantsByAgent;
}

// Recent access events shown per agent on the dashboard. Enforced in SQL by
// listRecentAgentAccessEvents and re-applied here as a safety net.
const MAX_ACCESS_EVENTS_PER_AGENT = 5;

export function collectRecentAgentAccessEvents(
  rows: Array<{
    id: string;
    agentId: string | null;
    action: string;
    createdAt: Date;
    toolId: string | null;
    toolName: string | null;
  }>,
) {
  const eventsByAgent = new Map<string, AgentAccessEvent[]>();

  for (const row of rows) {
    if (!row.agentId) {
      continue;
    }

    const bucket = eventsByAgent.get(row.agentId) ?? [];

    if (bucket.length >= MAX_ACCESS_EVENTS_PER_AGENT) {
      continue;
    }

    bucket.push({
      id: row.id,
      action: row.action as AgentAccessEvent["action"],
      createdAt: row.createdAt,
      toolId: row.toolId,
      toolName: row.toolName,
    });
    eventsByAgent.set(row.agentId, bucket);
  }

  return eventsByAgent;
}

export function summarizeToolGrantRows(
  grantRows: Array<{
    requestId: string;
    toolId: string;
    agentId: string;
    agentName: string;
    status: AccessGrantStatus;
  }>,
) {
  const summaryByTool = new Map<string, ToolAccessLists>();

  for (const grant of grantRows) {
    const bucket = summaryByTool.get(grant.toolId) ?? {
      approved: 0,
      pending: 0,
      approvedAgentList: [],
      pendingAgentList: [],
    };

    if (grant.status === "approved") {
      bucket.approved += 1;
      bucket.approvedAgentList.push({
        agentId: grant.agentId,
        agentName: grant.agentName,
      });
    }

    if (grant.status === "pending") {
      bucket.pending += 1;
      bucket.pendingAgentList.push({
        requestId: grant.requestId,
        agentId: grant.agentId,
        agentName: grant.agentName,
      });
    }

    summaryByTool.set(grant.toolId, bucket);
  }

  return summaryByTool;
}

async function getToolAccessLists(
  db: DbScope,
  organizationId: string,
  toolId: string,
) {
  const grantRows = await db
    .select({
      requestId: accessGrants.id,
      toolId: accessGrants.toolId,
      agentId: agents.id,
      agentName: agents.name,
      status: accessGrants.status,
    })
    .from(accessGrants)
    .innerJoin(agents, eq(accessGrants.agentId, agents.id))
    .where(
      and(
        eq(accessGrants.organizationId, organizationId),
        eq(accessGrants.toolId, toolId),
      ),
    )
    .orderBy(asc(agents.name));

  return summarizeToolGrantRows(grantRows).get(toolId);
}

async function listRecentAgentAccessEvents(
  organizationId: string,
  agentIds: string[],
) {
  if (agentIds.length === 0) {
    return new Map<string, AgentAccessEvent[]>();
  }

  const db = getDb();

  // The per-agent cap is applied in SQL, not in JS. This query previously
  // selected every matching audit row and discarded all but 5 per agent after
  // streaming them into the worker. Row volume here is attacker-influenced: an
  // agent holding one approved tool can append a `credential.vended` row per
  // fetch at its permitted 60/min, so a single compromised agent could grow
  // this result set without bound and take down every admin page that calls
  // it — on Workers, against the isolate's memory limit.
  const ranked = db
    .select({
      id: auditLog.id,
      agentId: sql<string | null>`json_extract(${auditLog.metadata}, '$.agentId')`.as(
        "agent_id",
      ),
      action: auditLog.action,
      createdAt: auditLog.createdAt,
      toolId: sql<string | null>`json_extract(${auditLog.metadata}, '$.toolId')`.as(
        "tool_id",
      ),
      toolName: sql<string | null>`coalesce(${tools.name}, json_extract(${auditLog.metadata}, '$.toolName'))`.as(
        "tool_name",
      ),
      rowNumber: sql<number>`row_number() over (
        partition by json_extract(${auditLog.metadata}, '$.agentId')
        order by ${auditLog.createdAt} desc
      )`.as("row_number"),
    })
    .from(auditLog)
    .leftJoin(
      tools,
      and(
        eq(tools.organizationId, organizationId),
        sql`${tools.id} = json_extract(${auditLog.metadata}, '$.toolId')`,
      ),
    )
    .where(
      and(
        eq(auditLog.organizationId, organizationId),
        inArray(auditLog.action, [...ACCESS_HISTORY_ACTIONS]),
        getAgentIdsFilter(agentIds),
      ),
    )
    .as("ranked");

  const rows = await db
    .select({
      id: ranked.id,
      agentId: ranked.agentId,
      action: ranked.action,
      createdAt: ranked.createdAt,
      toolId: ranked.toolId,
      toolName: ranked.toolName,
    })
    .from(ranked)
    .where(lte(ranked.rowNumber, MAX_ACCESS_EVENTS_PER_AGENT))
    .orderBy(desc(ranked.createdAt));

  return collectRecentAgentAccessEvents(rows);
}

async function listToolRows(organizationId: string) {
  const db = getDb();

  return db.query.tools.findMany({
    where: eq(tools.organizationId, organizationId),
    orderBy: desc(tools.createdAt),
  });
}

async function getExistingToolSnapshots(
  organizationId: string,
): Promise<ExistingToolConfigSnapshot[]> {
  const toolRows = await listToolRows(organizationId);

  return toolRows.map((tool) => ({
    id: tool.id,
    configKey: tool.configKey,
    name: tool.name,
    description: tool.description,
    url: tool.url,
    authType: tool.authType,
    credentialMode: tool.credentialMode,
    instructions: tool.instructions,
    credentialConfigured: Boolean(tool.credentialEncrypted),
  }));
}

type DashboardOverviewCounts = {
  agents: number;
  totalAgents: number;
  tools: number;
  pendingRequests: number;
  grantedAccess: number;
};

type DashboardOverviewSummary = {
  counts: DashboardOverviewCounts;
  onboarding: ReturnType<typeof getOrganizationOnboardingState>;
};

async function resolveToolConfigKey(
  db: DbScope,
  organizationId: string,
  label: string,
  preferredKey?: string,
) {
  const existing = await db
    .select({ configKey: tools.configKey })
    .from(tools)
    .where(eq(tools.organizationId, organizationId))
    .orderBy(asc(tools.configKey));
  const keys = new Set(existing.map((row) => row.configKey));

  if (preferredKey && !keys.has(preferredKey)) {
    return preferredKey;
  }

  return getUniqueToolConfigKey(preferredKey ?? label, (candidate) =>
    keys.has(candidate),
  );
}

async function getDashboardOverviewSummary(input: {
  organizationId: string;
  onboardingDismissedAt: Date | null;
  db: DbScope;
}): Promise<DashboardOverviewSummary> {
  const [[activeAgentCount], [totalAgentCount], [toolCount], [pendingGrantCount], [pendingToolSuggestionCount], [pendingInstructionSuggestionCount], [approvedCount]] =
    await Promise.all([
      input.db
        .select({ value: count() })
        .from(agents)
        .where(
          and(
            eq(agents.organizationId, input.organizationId),
            eq(agents.status, "active"),
          ),
        ),
      input.db
        .select({ value: count() })
        .from(agents)
        .where(eq(agents.organizationId, input.organizationId)),
      input.db
        .select({ value: count() })
        .from(tools)
        .where(eq(tools.organizationId, input.organizationId)),
      input.db
        .select({ value: count() })
        .from(accessGrants)
        .where(
          and(
            eq(accessGrants.organizationId, input.organizationId),
            eq(accessGrants.status, "pending"),
          ),
        ),
      input.db
        .select({ value: count() })
        .from(toolSuggestions)
        .where(
          and(
            eq(toolSuggestions.organizationId, input.organizationId),
            eq(toolSuggestions.status, "pending"),
          ),
        ),
      input.db
        .select({ value: count() })
        .from(toolInstructionSuggestions)
        .where(
          and(
            eq(toolInstructionSuggestions.organizationId, input.organizationId),
            eq(toolInstructionSuggestions.status, "pending"),
          ),
        ),
      input.db
        .select({ value: count() })
        .from(accessGrants)
        .where(
          and(
            eq(accessGrants.organizationId, input.organizationId),
            eq(accessGrants.status, "approved"),
          ),
        ),
    ]);

  return {
    counts: {
      agents: activeAgentCount?.value ?? 0,
      totalAgents: totalAgentCount?.value ?? 0,
      tools: toolCount?.value ?? 0,
      pendingRequests:
        (pendingGrantCount?.value ?? 0) +
        (pendingToolSuggestionCount?.value ?? 0) +
        (pendingInstructionSuggestionCount?.value ?? 0),
      grantedAccess: approvedCount?.value ?? 0,
    },
    onboarding: getOrganizationOnboardingState({
      totalAgentCount: totalAgentCount?.value ?? 0,
      toolCount: toolCount?.value ?? 0,
      onboardingDismissedAt: input.onboardingDismissedAt,
    }),
  };
}

const getCachedDashboardOverviewSummary = cache(
  async (organizationId: string, onboardingDismissedAtIso: string | null) =>
    getDashboardOverviewSummary({
      organizationId,
      onboardingDismissedAt: onboardingDismissedAtIso
        ? new Date(onboardingDismissedAtIso)
        : null,
      db: getDb(),
    }),
);

export async function getOrganizationDashboardOnboardingState(
  input: {
    organizationId: string;
    onboardingDismissedAt: Date | null;
  },
  db?: DbExecutor,
) {
  const summary = db
    ? await getDashboardOverviewSummary({
        organizationId: input.organizationId,
        onboardingDismissedAt: input.onboardingDismissedAt,
        db,
      })
    : await getCachedDashboardOverviewSummary(
        input.organizationId,
        input.onboardingDismissedAt?.toISOString() ?? null,
      );

  return summary.onboarding;
}

export async function getDashboardOverview(
  organizationId: string,
  onboardingDismissedAt: Date | null,
) {
  const summary = await getCachedDashboardOverviewSummary(
    organizationId,
    onboardingDismissedAt?.toISOString() ?? null,
  );
  const db = getDb();
  const [pendingRequests, recentAudit] = await Promise.all([
    listPendingRequests(organizationId),
    db.query.auditLog.findMany({
      where: eq(auditLog.organizationId, organizationId),
      orderBy: desc(auditLog.createdAt),
      limit: 8,
    }),
  ]);

  return {
    ...summary,
    pendingRequests: pendingRequests.slice(0, 5),
    recentAudit,
  };
}

export async function getDashboardSummary(
  organizationId: string,
  onboardingDismissedAt: Date | null,
): Promise<DashboardOverviewSummary> {
  return getCachedDashboardOverviewSummary(
    organizationId,
    onboardingDismissedAt?.toISOString() ?? null,
  );
}

export async function listRecentAuditForDashboard(
  organizationId: string,
  limit = 8,
) {
  const db = getDb();
  return db.query.auditLog.findMany({
    where: eq(auditLog.organizationId, organizationId),
    orderBy: desc(auditLog.createdAt),
    limit,
  });
}

export async function dismissOrganizationOnboarding(
  organizationId: string,
  db: DbExecutor = getDb(),
) {
  const now = new Date();

  const [organization] = await db
    .update(organizations)
    .set({
      onboardingDismissedAt: now,
      updatedAt: now,
    })
    .where(
      and(
        eq(organizations.id, organizationId),
        isNull(organizations.onboardingDismissedAt),
      ),
    )
    .returning({
      onboardingDismissedAt: organizations.onboardingDismissedAt,
    });

  if (organization) {
    return organization;
  }

  const [existing] = await db
    .select({
      onboardingDismissedAt: organizations.onboardingDismissedAt,
    })
    .from(organizations)
    .where(eq(organizations.id, organizationId))
    .limit(1);

  if (!existing) {
    throw new AppError("Organization not found.", 404);
  }

  return existing;
}

export async function listAgents(
  organizationId: string,
): Promise<AgentCatalogItem[]> {
  const db = getDb();
  const [agentRows, grantRows] = await Promise.all([
    db.query.agents.findMany({
      where: eq(agents.organizationId, organizationId),
      orderBy: desc(agents.createdAt),
    }),
    db
      .select({
        agentId: accessGrants.agentId,
        requestId: accessGrants.id,
        status: accessGrants.status,
        toolId: tools.id,
        toolName: tools.name,
        toolCredentialMode: tools.credentialMode,
      })
      .from(accessGrants)
      .innerJoin(tools, eq(accessGrants.toolId, tools.id))
      .where(eq(accessGrants.organizationId, organizationId)),
  ]);

  const recentAccessByAgent = await listRecentAgentAccessEvents(
    organizationId,
    agentRows.map((agent) => agent.id),
  );

  const grantsByAgent = summarizeAgentGrantRows(grantRows);

  return agentRows.map((agent) =>
    createAgentCatalogItem(
      agent,
      grantsByAgent.get(agent.id),
      recentAccessByAgent.get(agent.id)?.[0]?.createdAt ?? null,
    ),
  );
}

export async function createAgent(
  organizationId: string,
  input: { name: string; description: string },
  actor: Actor,
  options?: { db?: DbScope },
) {
  const db = options?.db ?? getDb();
  const apiKey = generateAgentApiKey();
  const apiKeyHash = hashAgentApiKey(apiKey);

  const [created] = await db
    .insert(agents)
    .values({
      organizationId,
      name: input.name,
      description: input.description,
      apiKeyHash,
      createdByUserId: actor.actorId,
      createdByEmail: actor.actorEmail,
    })
    .returning();

  await appendAuditLog({
    organizationId,
    actorType: "human",
    actorId: actor.actorId,
    actorLabel: actor.actorEmail,
    action: "agent.created",
    targetType: "agent",
    targetId: created.id,
    metadata: { name: created.name },
  });

  return {
    agentId: created.id,
    apiKey,
    instructions: `Add AGENTKEY_API_KEY=${apiKey} to the agent configuration.`,
    agent: createAgentCatalogItem(created),
  };
}

export async function updateAgent(
  organizationId: string,
  agentId: string,
  input: {
    name?: string;
    description?: string;
  },
  actor: Actor,
): Promise<AgentCatalogItem> {
  const db = getDb();
  const updated = await runDbMutation(async (tx) => {
    const existing = await tx.query.agents.findFirst({
      where: and(eq(agents.id, agentId), eq(agents.organizationId, organizationId)),
    });

    if (!existing) {
      throw new AppError("Agent not found.", 404);
    }

    const [nextAgent] = await tx
      .update(agents)
      .set({
        name: input.name ?? existing.name,
        description: input.description ?? existing.description,
        updatedAt: new Date(),
      })
      .where(and(eq(agents.id, agentId), eq(agents.organizationId, organizationId)))
      .returning();

    await appendAuditLog(
      {
        organizationId,
        actorType: "human",
        actorId: actor.actorId,
        actorLabel: actor.actorEmail,
        action: "agent.updated",
        targetType: "agent",
        targetId: nextAgent.id,
        metadata: {
          agentId: nextAgent.id,
          name: nextAgent.name,
        },
      },
      tx,
    );

    return nextAgent;
  });

  const [grantRows, recentAccessByAgent] = await Promise.all([
    db
      .select({
        agentId: accessGrants.agentId,
        requestId: accessGrants.id,
        status: accessGrants.status,
        toolId: tools.id,
        toolName: tools.name,
        toolCredentialMode: tools.credentialMode,
      })
      .from(accessGrants)
      .innerJoin(tools, eq(accessGrants.toolId, tools.id))
      .where(
        and(
          eq(accessGrants.organizationId, organizationId),
          eq(accessGrants.agentId, agentId),
        ),
      ),
    listRecentAgentAccessEvents(organizationId, [agentId]),
  ]);

  return createAgentCatalogItem(
    updated,
    summarizeAgentGrantRows(grantRows).get(agentId),
    recentAccessByAgent.get(agentId)?.[0]?.createdAt ?? null,
  );
}

export async function suspendAgent(
  organizationId: string,
  agentId: string,
  actor: Actor,
) {
  const db = getDb();
  const [updated] = await db
    .update(agents)
    .set({ status: "suspended", updatedAt: new Date() })
    .where(
      and(eq(agents.id, agentId), eq(agents.organizationId, organizationId)),
    )
    .returning();

  if (!updated) {
    throw new AppError("Agent not found.", 404);
  }

  await db
    .update(accessGrants)
    .set({
      status: "revoked",
      credentialEncrypted: null,
      totpSecretEncrypted: null,
      decidedAt: new Date(),
      decidedByUserId: actor.actorId,
      decidedByEmail: actor.actorEmail,
      updatedAt: new Date(),
    })
    .where(
      and(
        eq(accessGrants.organizationId, organizationId),
        eq(accessGrants.agentId, agentId),
        inArray(accessGrants.status, ["pending", "approved"]),
      ),
    );

  await appendAuditLog({
    organizationId,
    actorType: "human",
    actorId: actor.actorId,
    actorLabel: actor.actorEmail,
    action: "agent.suspended",
    targetType: "agent",
    targetId: agentId,
  });
}

export async function rotateAgentKey(
  organizationId: string,
  agentId: string,
  actor: Actor,
) {
  const db = getDb();
  const apiKey = generateAgentApiKey();
  const apiKeyHash = hashAgentApiKey(apiKey);

  const [updated] = await db
    .update(agents)
    .set({ apiKeyHash, updatedAt: new Date() })
    .where(
      and(eq(agents.id, agentId), eq(agents.organizationId, organizationId)),
    )
    .returning();

  if (!updated) {
    throw new AppError("Agent not found.", 404);
  }

  await appendAuditLog({
    organizationId,
    actorType: "human",
    actorId: actor.actorId,
    actorLabel: actor.actorEmail,
    action: "agent.key_rotated",
    targetType: "agent",
    targetId: agentId,
  });

  return {
    agentId,
    apiKey,
    instructions: `Replace the old AGENTKEY_API_KEY with ${apiKey}.`,
  };
}

function isUniqueViolationError(error: unknown) {
  const message = error instanceof Error ? error.message.toLowerCase() : "";
  return (
    (typeof error === "object" &&
      error !== null &&
      "code" in error &&
      (error as { code?: string }).code === "23505") ||
    message.includes("unique constraint") ||
    message.includes("constraint failed")
  );
}

async function assignToolToAgentInDb(
  db: DbScope,
  organizationId: string,
  agentId: string,
  input: {
    toolId: string;
    credential?: string;
    totpSecret?: string;
  },
  actor: Actor,
) {
  const now = new Date();
  const credential = input.credential?.trim();
  const totpSecret = input.totpSecret?.trim();
  const agent = await db.query.agents.findFirst({
    where: and(
      eq(agents.id, agentId),
      eq(agents.organizationId, organizationId),
    ),
  });

  if (!agent) {
    throw new AppError("Agent not found.", 404);
  }

  if (agent.status === "suspended") {
    throw new AppError("Suspended agents cannot be assigned tools.", 409);
  }

  const tool = await db.query.tools.findFirst({
    where: and(
      eq(tools.id, input.toolId),
      eq(tools.organizationId, organizationId),
    ),
  });

  if (!tool) {
    throw new AppError("Tool not found.", 404);
  }

  const existing = await db.query.accessGrants.findFirst({
    where: and(
      eq(accessGrants.organizationId, organizationId),
      eq(accessGrants.agentId, agentId),
      eq(accessGrants.toolId, input.toolId),
    ),
  });

  if (existing?.status === "approved") {
    return existing;
  }

  assertApprovalInput(tool.credentialMode, credential, tool.authType);

  const grantValues = {
    status: "approved" as const,
    reason: existing?.status === "pending" ? existing.reason : null,
    denialReason: null,
    credentialEncrypted:
      tool.credentialMode === "per_agent" && credential
        ? encryptSecret(credential, toolContext("credential", organizationId, input.toolId, agentId))
        : null,
    totpSecretEncrypted:
      tool.credentialMode === "per_agent" && totpSecret
        ? encryptSecret(normalizeTotpSecretForStorage(totpSecret), toolContext("totp", organizationId, input.toolId, agentId))
        : null,
    decidedByUserId: actor.actorId,
    decidedByEmail: actor.actorEmail,
    decidedAt: now,
    updatedAt: now,
  };

  // D1 executes this flow without a transaction. As with approveRequest,
  // persist the authorization audit before enabling access, so an audit
  // outage cannot leave an approved but unrecorded grant.
  const grantId = existing?.id ?? crypto.randomUUID();
  await appendAuditLog(
    {
      organizationId,
      actorType: resolveActorType(actor),
      actorId: actor.actorId,
      actorLabel: actor.actorEmail,
      action:
        existing?.status === "pending" ? "grant.approved" : "grant.assigned",
      targetType: "access_grant",
      targetId: grantId,
      metadata: {
        agentId,
        toolId: tool.id,
        toolName: tool.name,
      },
    },
    db,
  );

  const [grant] = existing
    ? await db
        .update(accessGrants)
        .set(grantValues)
        .where(and(
          eq(accessGrants.id, existing.id),
          eq(accessGrants.organizationId, organizationId),
          eq(accessGrants.status, existing.status),
          eq(accessGrants.updatedAt, existing.updatedAt),
        ))
        .returning()
    : await db
        .insert(accessGrants)
        .values({
          id: grantId,
          organizationId,
          agentId,
          toolId: input.toolId,
          ...grantValues,
        })
        .returning();

  if (!grant) {
    throw new AppError("The grant changed during assignment. Refresh and try again.", 409);
  }

  return grant;
}

export async function assignToolToAgent(
  organizationId: string,
  agentId: string,
  input: {
    toolId: string;
    credential?: string;
    totpSecret?: string;
  },
  actor: Actor,
  options?: { db?: DbScope },
) {
  try {
    if (options?.db) {
      return await assignToolToAgentInDb(
        options.db,
        organizationId,
        agentId,
        input,
        actor,
      );
    }

    return await runDbMutation(async (tx) =>
      assignToolToAgentInDb(
        tx as DbScope,
        organizationId,
        agentId,
        input,
        actor,
      ),
    );
  } catch (error) {
    if (isUniqueViolationError(error)) {
      throw new AppError("This agent already has a grant for this tool.", 409);
    }

    throw error;
  }
}

export async function revokeAgentToolAccess(
  organizationId: string,
  agentId: string,
  toolId: string,
  actor: Actor,
) {
  const db = getDb();
  const [existing] = await db
    .select({
      id: accessGrants.id,
      toolName: tools.name,
    })
    .from(accessGrants)
    .innerJoin(tools, eq(accessGrants.toolId, tools.id))
    .where(
      and(
        eq(accessGrants.organizationId, organizationId),
        eq(accessGrants.agentId, agentId),
        eq(accessGrants.toolId, toolId),
      ),
    )
    .limit(1);

  if (!existing) {
    throw new AppError("Access grant not found.", 404);
  }

  const [updated] = await db
    .update(accessGrants)
    .set({
      status: "revoked",
      credentialEncrypted: null,
      totpSecretEncrypted: null,
      decidedAt: new Date(),
      decidedByUserId: actor.actorId,
      decidedByEmail: actor.actorEmail,
      updatedAt: new Date(),
    })
    .where(
      and(
        eq(accessGrants.organizationId, organizationId),
        eq(accessGrants.agentId, agentId),
        eq(accessGrants.toolId, toolId),
      ),
    )
    .returning();

  await appendAuditLog({
    organizationId,
    actorType: resolveActorType(actor),
    actorId: actor.actorId,
    actorLabel: actor.actorEmail,
    action: "grant.revoked",
    targetType: "access_grant",
    targetId: updated.id,
    metadata: { agentId, toolId, toolName: existing.toolName },
  });
}

export async function listTools(organizationId: string) {
  const db = getDb();
  const [toolRows, grantStats, passkeyRows] = await Promise.all([
    listToolRows(organizationId),
    db
      .select({
        requestId: accessGrants.id,
        toolId: accessGrants.toolId,
        agentId: agents.id,
        agentName: agents.name,
        status: accessGrants.status,
      })
      .from(accessGrants)
      .innerJoin(agents, eq(accessGrants.agentId, agents.id))
      .where(eq(accessGrants.organizationId, organizationId))
      .orderBy(asc(agents.name)),
    queryToolPasskeysForOrgSafe(db, organizationId),
  ]);

  const summaryByTool = summarizeToolGrantRows(grantStats);
  const passkeyCountByTool = new Map<string, number>();
  for (const pk of passkeyRows) {
    passkeyCountByTool.set(
      pk.toolId,
      (passkeyCountByTool.get(pk.toolId) ?? 0) + 1,
    );
  }

  return toolRows.map((tool) =>
    toToolCatalogItem(
      tool,
      summaryByTool.get(tool.id),
      passkeyCountByTool.get(tool.id) ?? 0,
    ),
  );
}

async function createToolInDb(
  db: DbScope,
  organizationId: string,
  input: {
    configKey?: string;
    name: string;
    description: string;
    url?: string;
    authType: typeof tools.$inferInsert.authType;
    rotationPolicy?: typeof tools.$inferInsert.rotationPolicy;
    authMetadata?: typeof tools.$inferInsert.authMetadata;
    credentialMode: ToolCredentialMode;
    credential?: string;
    credentialExpiresAt?: string | null;
    totpSecret?: string;
    instructions?: string;
    sourceSuggestionId?: string;
    grantAgentIds?: string[];
  },
  actor: Actor,
  options?: { suppressAudit?: boolean },
) {
  const now = new Date();
  const sharedCredential = input.credential?.trim();
  const sharedTotpSecret = input.totpSecret?.trim();
  const nextInstructions = input.instructions?.trim() || null;
  const requestedGrantAgentIds = Array.from(new Set(input.grantAgentIds ?? []));

  // D1 runs without true multi-statement rollback, so validate target agents
  // before inserting the tool row.
  if (requestedGrantAgentIds.length > 0) {
    if (input.credentialMode !== "shared") {
      throw new AppError(
        "Only shared tools can grant access immediately during creation.",
        400,
      );
    }

    const matchedAgents = await db.query.agents.findMany({
      where: and(
        eq(agents.organizationId, organizationId),
        inArray(agents.id, requestedGrantAgentIds),
      ),
    });

    if (matchedAgents.length !== requestedGrantAgentIds.length) {
      throw new AppError("One or more selected agents were not found.", 404);
    }

    if (matchedAgents.some((agent) => agent.status === "suspended")) {
      throw new AppError("Suspended agents cannot be assigned tools.", 409);
    }
  }
  const configKey = await resolveToolConfigKey(
    db,
    organizationId,
    input.name,
    input.configKey,
  );
  const toolId = crypto.randomUUID();
  const [created] = await db
    .insert(tools)
    .values({
      id: toolId,
      organizationId,
      configKey,
      name: input.name,
      description: input.description,
      url: normalizeToolUrl(input.url) ?? null,
      authType: input.authType,
      rotationPolicy: input.rotationPolicy ?? "periodic",
      authMetadata: input.authMetadata ?? null,
      credentialMode: input.credentialMode,
      credentialEncrypted: sharedCredential ? encryptSecret(sharedCredential, toolContext("credential", organizationId, toolId)) : null,
      totpSecretEncrypted:
        input.credentialMode === "shared" && sharedTotpSecret
          ? encryptSecret(normalizeTotpSecretForStorage(sharedTotpSecret), toolContext("totp", organizationId, toolId))
          : null,
      credentialLastRotatedAt:
        input.credentialMode === "shared" && sharedCredential ? now : null,
      credentialExpiresAt:
        input.credentialMode === "shared" && input.credentialExpiresAt
          ? new Date(input.credentialExpiresAt)
          : null,
      instructions: nextInstructions,
      addedByUserId: actor.actorId,
      addedByEmail: actor.actorEmail,
    })
    .returning();

  const version = await createToolInstructionVersion(db, {
    organizationId,
    toolId: created.id,
    instructions: nextInstructions,
    source: "tool_create",
    actor,
  });

  await appendAuditLog(
    {
      organizationId,
      actorType: resolveActorType(actor),
      actorId: actor.actorId,
      actorLabel: actor.actorEmail,
      action: "tool.instructions.version_created",
      targetType: "tool_instruction_version",
      targetId: version.id,
      metadata: {
        source: "tool_create",
        toolId: created.id,
        toolName: created.name,
      },
    },
    db,
  );

  const [createdWithVersion] = await db
    .update(tools)
    .set({
      currentInstructionVersionId: version.id,
      updatedAt: now,
    })
    .where(and(eq(tools.id, created.id), eq(tools.organizationId, organizationId)))
    .returning();

  if (!options?.suppressAudit) {
    await appendAuditLog(
      {
        organizationId,
        actorType: resolveActorType(actor),
        actorId: actor.actorId,
        actorLabel: actor.actorEmail,
        action: "tool.created",
        targetType: "tool",
        targetId: created.id,
        metadata: {
          credentialMode: created.credentialMode,
          name: created.name,
          toolId: created.id,
          toolName: created.name,
        },
      },
      db,
    );
  }

  await resolveMatchingToolSuggestionsForTool(db, {
    organizationId,
    tool: {
      id: created.id,
      name: created.name,
      url: created.url,
    },
    actor,
    sourceSuggestionId: input.sourceSuggestionId,
    resolutionSource: input.sourceSuggestionId
      ? "source_suggestion"
      : "tool_created",
  });

  for (const agentId of requestedGrantAgentIds) {
    await assignToolToAgentInDb(
      db,
      organizationId,
      agentId,
      { toolId: created.id },
      actor,
    );
  }

  const accessSummary = await getToolAccessLists(
    db,
    organizationId,
    createdWithVersion.id,
  );

  return toToolCatalogItem(createdWithVersion, accessSummary);
}

export async function createTool(
  organizationId: string,
  input: {
    configKey?: string;
    name: string;
    description: string;
    url?: string;
    authType: typeof tools.$inferInsert.authType;
    rotationPolicy?: typeof tools.$inferInsert.rotationPolicy;
    authMetadata?: typeof tools.$inferInsert.authMetadata;
    credentialMode: ToolCredentialMode;
    credential?: string;
    credentialExpiresAt?: string | null;
    totpSecret?: string;
    instructions?: string;
    sourceSuggestionId?: string;
    grantAgentIds?: string[];
  },
  actor: Actor,
  options?: { suppressAudit?: boolean; db?: DbScope },
) {
  if (options?.db) {
    return createToolInDb(options.db, organizationId, input, actor, options);
  }

  return runDbMutation(async (tx) =>
    createToolInDb(tx as DbScope, organizationId, input, actor, options),
  );
}

export async function updateTool(
  organizationId: string,
  toolId: string,
  input: {
    name?: string;
    description?: string;
    url?: string;
    authType?: typeof tools.$inferInsert.authType;
    rotationPolicy?: typeof tools.$inferInsert.rotationPolicy;
    authMetadata?: typeof tools.$inferInsert.authMetadata;
    credential?: string;
    totpSecret?: string;
    clearTotpSecret?: boolean;
    instructions?: string;
    credentialExpiresAt?: string | null;
    acceptedInstructionSuggestionId?: string;
    acceptedInstructionSuggestionIds?: string[];
    restoreInstructionVersionId?: string;
  },
  actor: Actor,
) {
  return runDbMutation(async (tx) => {
    const existing = await tx.query.tools.findFirst({
      where: and(eq(tools.id, toolId), eq(tools.organizationId, organizationId)),
    });

    if (!existing) {
      throw new AppError("Tool not found.", 404);
    }

    if (existing.credentialMode === "per_agent" && input.credential) {
      throw new AppError(
        "Per-agent tools cannot store a shared credential.",
        400,
      );
    }

    if (
      existing.credentialMode === "per_agent" &&
      (input.totpSecret || input.clearTotpSecret)
    ) {
      throw new AppError(
        "Per-agent tools cannot store a shared TOTP secret.",
        400,
      );
    }

    if (!existing.currentInstructionVersionId) {
      throw new AppError("Instruction history is not configured for this tool.", 500);
    }

    const nextCredential = input.credential?.trim();
    const shouldRotateCredential =
      existing.credentialMode === "shared" && Boolean(nextCredential);
    const nextTotpSecret = input.totpSecret?.trim();
    const shouldRotateTotp =
      existing.credentialMode === "shared" && Boolean(nextTotpSecret);
    const shouldClearTotp =
      existing.credentialMode === "shared" &&
      Boolean(input.clearTotpSecret) &&
      !shouldRotateTotp;
    const nextCredentialExpiresAt =
      input.credentialExpiresAt === undefined
        ? existing.credentialExpiresAt
        : input.credentialExpiresAt === null
          ? null
          : new Date(input.credentialExpiresAt);
    const restoredVersion = input.restoreInstructionVersionId
      ? await tx.query.toolInstructionVersions.findFirst({
          where: and(
            eq(toolInstructionVersions.organizationId, organizationId),
            eq(toolInstructionVersions.toolId, toolId),
            eq(toolInstructionVersions.id, input.restoreInstructionVersionId),
          ),
        })
      : null;

    if (input.restoreInstructionVersionId && !restoredVersion) {
      throw new AppError("Instruction version not found.", 404);
    }

    const requestedAcceptIds = [
      ...new Set(
        [
          ...(input.acceptedInstructionSuggestionId
            ? [input.acceptedInstructionSuggestionId]
            : []),
          ...(input.acceptedInstructionSuggestionIds ?? []),
        ].filter(Boolean),
      ),
    ];

    const acceptedSuggestions: Array<typeof toolInstructionSuggestions.$inferSelect> = [];
    for (const suggestionId of requestedAcceptIds) {
      const suggestion = await tx.query.toolInstructionSuggestions.findFirst({
        where: and(
          eq(toolInstructionSuggestions.organizationId, organizationId),
          eq(toolInstructionSuggestions.toolId, toolId),
          eq(toolInstructionSuggestions.id, suggestionId),
        ),
      });

      if (!suggestion) {
        throw new AppError("Instruction suggestion not found.", 404);
      }

      if (suggestion.status !== "pending") {
        throw new AppError(
          "This instruction suggestion is no longer pending.",
          409,
        );
      }

      acceptedSuggestions.push(suggestion);
    }

    const nextInstructions =
      restoredVersion && input.instructions === undefined
        ? restoredVersion.instructions
        : input.instructions === undefined
          ? existing.instructions
          : input.instructions || null;
    const shouldCreateInstructionVersion =
      restoredVersion !== null ||
      acceptedSuggestions.length > 0 ||
      (nextInstructions ?? "") !== (existing.instructions ?? "");
    const versionSource =
      restoredVersion !== null
        ? "restore"
        : acceptedSuggestions.length > 0
          ? "suggestion_accept"
          : "manual";
    const version = shouldCreateInstructionVersion
      ? await createToolInstructionVersion(tx, {
          organizationId,
          toolId,
          instructions: nextInstructions,
          source: versionSource,
          actor,
        })
      : null;

    const [updated] = await tx
      .update(tools)
      .set({
        name: input.name ?? existing.name,
        description: input.description ?? existing.description,
        url:
          input.url === undefined
            ? existing.url
            : normalizeToolUrl(input.url) ?? null,
        authType: input.authType ?? existing.authType,
        ...(input.rotationPolicy !== undefined
          ? { rotationPolicy: input.rotationPolicy }
          : {}),
        ...(input.authMetadata !== undefined
          ? { authMetadata: input.authMetadata }
          : {}),
        instructions: nextInstructions,
        currentInstructionVersionId:
          version?.id ?? existing.currentInstructionVersionId,
        // A metadata-only edit must never replay a stale secret or expiration
        // over a concurrent rotation, including an online format migration.
        ...(shouldRotateCredential && nextCredential ? {
          credentialEncrypted: encryptSecret(
            nextCredential, toolContext("credential", organizationId, toolId),
          ),
          credentialLastRotatedAt: new Date(),
        } : {}),
        ...(shouldRotateTotp && nextTotpSecret ? {
          totpSecretEncrypted: encryptSecret(
            normalizeTotpSecretForStorage(nextTotpSecret),
            toolContext("totp", organizationId, toolId),
          ),
        } : shouldClearTotp ? { totpSecretEncrypted: null } : {}),
        ...(existing.credentialMode === "shared" && input.credentialExpiresAt !== undefined
          ? { credentialExpiresAt: nextCredentialExpiresAt } : {}),
        updatedAt: new Date(),
      })
      .where(and(eq(tools.id, toolId), eq(tools.organizationId, organizationId)))
      .returning();

    const actorType = resolveActorType(actor);

    await appendAuditLog(
      {
        organizationId,
        actorType,
        actorId: actor.actorId,
        actorLabel: actor.actorEmail,
        action: "tool.updated",
        targetType: "tool",
        targetId: updated.id,
        metadata: {
          rotatedCredential: shouldRotateCredential,
          rotatedTotp: shouldRotateTotp,
          clearedTotp: shouldClearTotp,
          credentialMode: updated.credentialMode,
          name: updated.name,
          ...(version ? { instructionVersionSource: versionSource } : {}),
          toolId: updated.id,
          toolName: updated.name,
        },
      },
      tx,
    );

    if (version) {
      await appendAuditLog(
        {
          organizationId,
          actorType,
          actorId: actor.actorId,
          actorLabel: actor.actorEmail,
          action: "tool.instructions.version_created",
          targetType: "tool_instruction_version",
          targetId: version.id,
          metadata: {
            source: versionSource,
            toolId: updated.id,
            toolName: updated.name,
          },
        },
        tx,
      );
    }

    if (restoredVersion && version) {
      await appendAuditLog(
        {
          organizationId,
          actorType,
          actorId: actor.actorId,
          actorLabel: actor.actorEmail,
          action: "tool.instructions.restored",
          targetType: "tool_instruction_version",
          targetId: version.id,
          metadata: {
            restoredFromVersionId: restoredVersion.id,
            toolId: updated.id,
            toolName: updated.name,
          },
        },
        tx,
      );
    }

    if (acceptedSuggestions.length > 0 && version) {
      for (const acceptedSuggestion of acceptedSuggestions) {
        await tx
          .update(toolInstructionSuggestions)
          .set({
            status: "accepted",
            acceptedVersionId: version.id,
            decidedByUserId: actor.actorId,
            decidedByEmail: actor.actorEmail,
            decidedAt: new Date(),
            updatedAt: new Date(),
          })
          .where(eq(toolInstructionSuggestions.id, acceptedSuggestion.id));

        await appendAuditLog(
          {
            organizationId,
            actorType,
            actorId: actor.actorId,
            actorLabel: actor.actorEmail,
            action: "tool_instruction_suggestion.accepted",
            targetType: "tool_instruction_suggestion",
            targetId: acceptedSuggestion.id,
            metadata: {
              toolId: updated.id,
              toolName: updated.name,
              instructionVersionId: version.id,
            },
          },
          tx,
        );
      }
    }

    await resolveMatchingToolSuggestionsForTool(tx, {
      organizationId,
      tool: {
        id: updated.id,
        name: updated.name,
        url: updated.url,
      },
      actor,
      resolutionSource: "tool_updated",
    });

    const [accessSummary, passkeyRows] = await Promise.all([
      getToolAccessLists(tx, organizationId, toolId),
      queryToolPasskeysByToolSafe(tx, organizationId, toolId),
    ]);
    return toToolCatalogItem(updated, accessSummary, passkeyRows.length);
  });
}

export async function deleteTool(
  organizationId: string,
  toolId: string,
  actor: Actor,
) {
  return runDbMutation(async (tx) => {
    const [existing] = await tx
      .select({
        id: tools.id,
        name: tools.name,
      })
      .from(tools)
      .where(and(eq(tools.id, toolId), eq(tools.organizationId, organizationId)))
      .limit(1);

    if (!existing) {
      throw new AppError("Tool not found.", 404);
    }

    const grantRows = await tx
      .select({
        id: accessGrants.id,
        agentId: accessGrants.agentId,
        status: accessGrants.status,
      })
      .from(accessGrants)
      .where(
        and(
          eq(accessGrants.organizationId, organizationId),
          eq(accessGrants.toolId, toolId),
          inArray(accessGrants.status, ["pending", "approved"]),
        ),
      );

    let approvedCount = 0;
    let pendingCount = 0;

    for (const grant of grantRows) {
      if (grant.status === "approved") {
        approvedCount += 1;
      }

      if (grant.status === "pending") {
        pendingCount += 1;
      }

      await appendAuditLog(
        {
          organizationId,
          actorType: "human",
          actorId: actor.actorId,
          actorLabel: actor.actorEmail,
          action: "grant.revoked",
          targetType: "access_grant",
          targetId: grant.id,
          metadata: {
            agentId: grant.agentId,
            toolId: existing.id,
            toolName: existing.name,
          },
        },
        tx,
      );
    }

    const [deleted] = await tx
      .delete(tools)
      .where(and(eq(tools.id, toolId), eq(tools.organizationId, organizationId)))
      .returning({
        id: tools.id,
        name: tools.name,
      });

    if (!deleted) {
      throw new AppError("Tool not found.", 404);
    }

    await appendAuditLog(
      {
        organizationId,
        actorType: "human",
        actorId: actor.actorId,
        actorLabel: actor.actorEmail,
        action: "tool.deleted",
        targetType: "tool",
        targetId: deleted.id,
        metadata: {
          toolId: deleted.id,
          toolName: deleted.name,
          approvedCount,
          pendingCount,
        },
      },
      tx,
    );

    return {
      toolId: deleted.id,
      toolName: deleted.name,
      approvedCount,
      pendingCount,
    };
  });
}

export async function exportToolCatalog(
  organizationId: string,
  format: ToolCatalogFormat,
) {
  const toolRows = await listToolRows(organizationId);

  return formatToolCatalog(
    {
      version: 1,
      tools: toolRows
        .slice()
        .sort((left, right) => left.configKey.localeCompare(right.configKey))
        .map((tool) => ({
          key: tool.configKey,
          name: tool.name,
          description: tool.description,
          url: tool.url,
          authType: tool.authType,
          credentialMode: tool.credentialMode,
          instructions: tool.instructions ?? "",
          credentialConfigured: Boolean(tool.credentialEncrypted),
        })),
    },
    format,
  );
}

export async function previewToolCatalogImport(
  organizationId: string,
  input: {
    body: string;
    contentType?: string | null;
  },
) {
  const [{ importedTools, invalidItems }, existingTools] = await Promise.all([
    Promise.resolve(parseToolCatalogDocument(input)),
    getExistingToolSnapshots(organizationId),
  ]);

  return diffToolCatalog(existingTools, importedTools, invalidItems);
}

export async function applyToolCatalogImport(
  organizationId: string,
  input: {
    body: string;
    contentType?: string | null;
  },
  actor: Actor,
) {
  const db = getDb();
  const { importedTools, invalidItems } = parseToolCatalogDocument(input);
  const existingTools = await getExistingToolSnapshots(organizationId);
  const diff = diffToolCatalog(existingTools, importedTools, invalidItems);

  if (diff.counts.invalid > 0) {
    throw new AppError(
      "Import contains invalid tool definitions.",
      400,
      "Fix the invalid entries in the preview before applying the import.",
    );
  }

  const existingByKey = new Map(existingTools.map((tool) => [tool.configKey, tool]));
  let created = 0;
  let updated = 0;

  for (const imported of diff.importedTools) {
    const existing = existingByKey.get(imported.key);

    if (!existing) {
      await createTool(
        organizationId,
        {
          configKey: imported.key,
          name: imported.name,
          description: imported.description,
          url: imported.url ?? undefined,
          authType: imported.authType,
          credentialMode: imported.credentialMode,
          instructions: imported.instructions,
        },
        actor,
        { suppressAudit: true },
      );
      created += 1;
      continue;
    }

    if (
      existing.name === imported.name &&
      existing.description === imported.description &&
      (existing.url ?? null) === imported.url &&
      existing.authType === imported.authType &&
      existing.credentialMode === imported.credentialMode &&
      (existing.instructions ?? "") === imported.instructions
    ) {
      continue;
    }

    const [result] = await db
      .update(tools)
      .set({
        name: imported.name,
        description: imported.description,
        url: imported.url,
        authType: imported.authType,
        instructions: imported.instructions || null,
        updatedAt: new Date(),
      })
      .where(
        and(
          eq(tools.id, existing.id),
          eq(tools.organizationId, organizationId),
        ),
      )
      .returning();

    if (!result) {
      throw new AppError("Tool not found during import update.", 404);
    }

    updated += 1;
  }

  await appendAuditLog({
    organizationId,
    actorType: "human",
    actorId: actor.actorId,
    actorLabel: actor.actorEmail,
    action: "config.import_applied",
    targetType: "tool_catalog",
    targetId: organizationId,
    metadata: {
      created,
      updated,
      unchanged: diff.counts.unchanged,
      removedPreviewOnly: diff.counts.remove,
    },
  });

  return diff;
}

export async function listPendingRequests(organizationId: string) {
  const db = getDb();
  const [accessRequests, toolSuggestionRequests, instructionSuggestionRequests] =
    await Promise.all([
    db
    .select({
      kind: sql<"access_request">`'access_request'`.as("kind"),
      id: accessGrants.id,
      agentId: agents.id,
      agentName: agents.name,
      agentDescription: agents.description,
      toolId: tools.id,
      toolName: tools.name,
      toolAuthType: tools.authType,
      toolCredentialMode: tools.credentialMode,
      reason: accessGrants.reason,
      requestedAt: accessGrants.requestedAt,
    })
    .from(accessGrants)
    .innerJoin(agents, eq(accessGrants.agentId, agents.id))
    .innerJoin(tools, eq(accessGrants.toolId, tools.id))
    .where(
      and(
        eq(accessGrants.organizationId, organizationId),
        eq(accessGrants.status, "pending"),
      ),
    )
    .orderBy(desc(accessGrants.requestedAt)),
    listPendingToolSuggestions(organizationId),
    listPendingToolInstructionSuggestions(organizationId),
  ]);

  return [...accessRequests, ...toolSuggestionRequests, ...instructionSuggestionRequests].sort(
    (left, right) => right.requestedAt.getTime() - left.requestedAt.getTime(),
  ) as PendingAdminRequestItem[];
}

export async function getPendingToolSuggestion(
  organizationId: string,
  suggestionId: string,
) {
  const suggestion = await getToolSuggestionById(organizationId, suggestionId);

  if (!suggestion || suggestion.status !== "pending") {
    return null;
  }

  return suggestion;
}

export async function getPendingToolInstructionSuggestion(
  organizationId: string,
  suggestionId: string,
) {
  return getPendingToolInstructionSuggestionById(organizationId, suggestionId);
}

export async function approveRequest(
  organizationId: string,
  requestId: string,
  credential: string | undefined,
  actor: Actor,
  options?: { totpSecret?: string },
) {
  return runDbMutation(async (tx) => {
    const pending = await tx
      .select({
        id: accessGrants.id,
        agentId: accessGrants.agentId,
        toolId: accessGrants.toolId,
        toolName: tools.name,
        status: accessGrants.status,
        toolCredentialMode: tools.credentialMode,
        toolAuthType: tools.authType,
      })
      .from(accessGrants)
      .innerJoin(tools, eq(accessGrants.toolId, tools.id))
      .where(
        and(
          eq(accessGrants.id, requestId),
          eq(accessGrants.organizationId, organizationId),
        ),
      )
      .limit(1);

    const grant = pending[0];

    if (!grant) {
      throw new AppError("Request not found.", 404);
    }

    if (grant.status !== "pending") {
      throw new AppError("Only pending requests can be approved.", 409);
    }

    assertApprovalInput(grant.toolCredentialMode, credential, grant.toolAuthType);

    const now = new Date();
    const totpSecret = options?.totpSecret?.trim();
    const credentialEncrypted =
      grant.toolCredentialMode === "per_agent" && credential
        ? encryptSecret(credential, toolContext("credential", organizationId, grant.toolId, grant.agentId))
        : null;
    const totpSecretEncrypted =
      grant.toolCredentialMode === "per_agent" && totpSecret
        ? encryptSecret(normalizeTotpSecretForStorage(totpSecret), toolContext("totp", organizationId, grant.toolId, grant.agentId))
        : null;

    await appendAuditLog(
      {
        organizationId,
        actorType: resolveActorType(actor),
        actorId: actor.actorId,
        actorLabel: actor.actorEmail,
        action: "grant.approved",
        targetType: "access_grant",
        targetId: requestId,
        metadata: {
          agentId: grant.agentId,
          toolId: grant.toolId,
          toolName: grant.toolName,
        },
      },
      tx,
    );

    const [updated] = await tx
      .update(accessGrants)
      .set({
        status: "approved",
        denialReason: null,
        credentialEncrypted,
        totpSecretEncrypted,
        decidedByUserId: actor.actorId,
        decidedByEmail: actor.actorEmail,
        decidedAt: now,
        updatedAt: now,
      })
      .where(
        and(
          eq(accessGrants.id, requestId),
          eq(accessGrants.organizationId, organizationId),
          eq(accessGrants.status, "pending"),
        ),
      )
      .returning();

    if (!updated) {
      throw new AppError("Only pending requests can be approved.", 409);
    }

    return updated;
  });
}

export async function denyRequest(
  organizationId: string,
  requestId: string,
  reason: string | undefined,
  actor: Actor,
) {
  const db = getDb();
  const pending = await db
    .select({
      id: accessGrants.id,
      agentId: accessGrants.agentId,
      toolId: accessGrants.toolId,
      toolName: tools.name,
      status: accessGrants.status,
    })
    .from(accessGrants)
    .innerJoin(tools, eq(accessGrants.toolId, tools.id))
    .where(
      and(
        eq(accessGrants.id, requestId),
        eq(accessGrants.organizationId, organizationId),
      ),
    )
    .limit(1);

  const grant = pending[0];

  if (!grant || grant.status !== "pending") {
    throw new AppError("Pending request not found.", 404);
  }

  const [updated] = await db
    .update(accessGrants)
    .set({
      status: "denied",
      denialReason: reason?.trim() || null,
      credentialEncrypted: null,
      totpSecretEncrypted: null,
      decidedByUserId: actor.actorId,
      decidedByEmail: actor.actorEmail,
      decidedAt: new Date(),
      updatedAt: new Date(),
    })
    .where(
      and(
        eq(accessGrants.id, requestId),
        eq(accessGrants.organizationId, organizationId),
        eq(accessGrants.status, "pending"),
      ),
    )
    .returning();

  await appendAuditLog({
    organizationId,
    actorType: resolveActorType(actor),
    actorId: actor.actorId,
    actorLabel: actor.actorEmail,
    action: "grant.denied",
    targetType: "access_grant",
    targetId: updated.id,
    metadata: {
      agentId: grant.agentId,
      toolId: grant.toolId,
      toolName: grant.toolName,
    },
  });

  return updated;
}

export async function listAuditEvents(
  organizationId: string,
  filters: {
    action?: string;
    agentId?: string;
    toolId?: string;
    from?: string;
    to?: string;
    limit?: number;
  },
) {
  const db = getDb();
  const clauses = [eq(auditLog.organizationId, organizationId)];

  if (filters.action) {
    clauses.push(eq(auditLog.action, filters.action));
  }

  if (filters.agentId) {
    clauses.push(
      sql`json_extract(${auditLog.metadata}, '$.agentId') = ${filters.agentId}`,
    );
  }

  if (filters.toolId) {
    clauses.push(
      or(
        sql`json_extract(${auditLog.metadata}, '$.toolId') = ${filters.toolId}`,
        and(
          eq(auditLog.targetType, "tool"),
          eq(auditLog.targetId, filters.toolId),
        ),
      )!,
    );
  }

  if (filters.from) {
    clauses.push(gte(auditLog.createdAt, new Date(filters.from)));
  }

  if (filters.to) {
    clauses.push(lte(auditLog.createdAt, new Date(filters.to)));
  }

  return db.query.auditLog.findMany({
    where: and(...clauses),
    orderBy: desc(auditLog.createdAt),
    limit: filters.limit ?? 100,
  });
}

export async function getRecentToolActivity(
  organizationId: string,
  toolId: string,
  limit = 5,
): Promise<RecentToolActivityEvent[]> {
  const events = await listAuditEvents(organizationId, {
    toolId,
    limit,
  });

  return events.map((event) => ({
    id: event.id,
    action: event.action,
    createdAt: event.createdAt,
      actorLabel: event.actorLabel,
    }));
}

export type AdminLoginCredentialField = "username" | "password" | "otp";
export type AdminLoginCredentialAccessMode = "copy" | "reveal";

export async function getLoginCredentialFieldForAdmin(
  organizationId: string,
  toolId: string,
  input: {
    field: AdminLoginCredentialField;
    mode?: AdminLoginCredentialAccessMode;
    agentId?: string;
  },
  actor: {
    actorId: string;
    actorEmail: string;
    actorType: "human";
  },
  requestMetadata?: {
    ip: string | null;
    userAgent: string | null;
  },
) {
  if (actor.actorType !== "human") {
    throw new AppError(
      "Only authenticated human admins can access login credentials.",
      403,
    );
  }

  const db = getDb();
  const tool = await db.query.tools.findFirst({
    where: and(
      eq(tools.id, toolId),
      eq(tools.organizationId, organizationId),
    ),
  });

  if (!tool) {
    throw new AppError("Tool not found.", 404);
  }

  if (tool.authType !== "login") {
    throw new AppError(
      "Admin credential copy is only available for login (username + password) tools.",
      400,
    );
  }

  let credentialEncrypted: string | null = null;
  let totpSecretEncrypted: string | null = null;
  let resolvedAgent: { id: string; name: string } | null = null;

  if (tool.credentialMode === "shared") {
    if (input.agentId) {
      throw new AppError(
        "Shared login tools do not use per-agent credentials.",
        400,
      );
    }
    credentialEncrypted = tool.credentialEncrypted;
    totpSecretEncrypted = tool.totpSecretEncrypted;
  } else {
    if (!input.agentId) {
      throw new AppError(
        "Select an approved agent to access its per-agent login credential.",
        400,
      );
    }

    const [grant, agent] = await Promise.all([
      db.query.accessGrants.findFirst({
        where: and(
          eq(accessGrants.organizationId, organizationId),
          eq(accessGrants.agentId, input.agentId),
          eq(accessGrants.toolId, tool.id),
        ),
      }),
      db.query.agents.findFirst({
        where: and(
          eq(agents.id, input.agentId),
          eq(agents.organizationId, organizationId),
        ),
      }),
    ]);

    if (!agent || !grant || grant.status !== "approved") {
      throw new AppError(
        "No approved login credential found for this agent.",
        404,
      );
    }

    credentialEncrypted = grant.credentialEncrypted;
    totpSecretEncrypted = grant.totpSecretEncrypted;
    resolvedAgent = { id: agent.id, name: agent.name };
  }

  let resolvedValue: string;
  let expiresInSeconds: number | undefined;

  if (input.field === "otp") {
    if (!totpSecretEncrypted) {
      throw new AppError("2FA / TOTP is not configured for this login.", 404);
    }
    const otp = generateTotpSnapshot(decryptSecret(totpSecretEncrypted, toolContext("totp", organizationId, tool.id, resolvedAgent?.id)));
    resolvedValue = otp.code;
    expiresInSeconds = otp.expires_in_seconds;
  } else {
    if (!credentialEncrypted) {
      throw new AppError(
        "No login credential is stored for this tool yet.",
        404,
      );
    }
    const decrypted = decryptSecret(credentialEncrypted, toolContext("credential", organizationId, tool.id, resolvedAgent?.id));
    const loginFields = extractLoginCredentialFields(decrypted);
    const candidate =
      input.field === "username" ? loginFields.username : loginFields.password;

    if (!candidate) {
      throw new AppError(
        input.field === "username"
          ? "No username or email is stored on this login credential."
          : "No password is stored on this login credential.",
        404,
      );
    }

    resolvedValue = candidate;
  }

  const accessMode: AdminLoginCredentialAccessMode = input.mode ?? "copy";

  // Fail closed: the secret is never returned unless the audit entry commits.
  await appendAuditLog({
    organizationId,
    actorType: "human",
    actorId: actor.actorId,
    actorLabel: actor.actorEmail,
    action: "credential.admin_accessed",
    targetType: "tool",
    targetId: tool.id,
    metadata: {
      toolId: tool.id,
      toolName: tool.name,
      field: input.field,
      mode: accessMode,
      credentialMode: tool.credentialMode,
      ...(resolvedAgent
        ? { agentId: resolvedAgent.id, agentName: resolvedAgent.name }
        : {}),
      ip: requestMetadata?.ip?.slice(0, 45) ?? null,
      userAgent: requestMetadata?.userAgent?.slice(0, 256) ?? null,
    },
  });

  return {
    toolId: tool.id,
    field: input.field,
    value: resolvedValue,
    ...(expiresInSeconds !== undefined ? { expiresInSeconds } : {}),
  };
}

export async function getRecentAgentActivity(
  organizationId: string,
  agentId: string,
  limit = 5,
): Promise<AgentRecentActivityEvent[]> {
  const events = await listAuditEvents(organizationId, {
    agentId,
    limit,
  });

  return events.map((event) => ({
    id: event.id,
    action: event.action,
    createdAt: event.createdAt,
    toolId:
      event.metadata &&
      typeof event.metadata === "object" &&
      typeof event.metadata.toolId === "string"
        ? event.metadata.toolId
        : null,
    toolName:
      event.metadata &&
      typeof event.metadata === "object" &&
      typeof event.metadata.toolName === "string"
        ? event.metadata.toolName
        : null,
  }));
}
