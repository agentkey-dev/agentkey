import { and, desc, eq, inArray } from "drizzle-orm";

import { appendAuditLog } from "@/lib/audit";
import {
  getToolSuggestionCooldownUntil,
  getToolSuggestionIdentity,
  shouldDismissedSuggestionBlockOrReopen,
  toolMatchesSuggestionIdentity,
  toolSuggestionsMatch,
} from "@/lib/core/tool-suggestions";
import { getToolDomain } from "@/lib/tool-branding";
import { getDb, runDbMutation, type DbScope } from "@/lib/db/client";
import {
  accessGrants,
  agents,
  toolSuggestionAgents,
  toolSuggestions,
  tools,
} from "@/lib/db/schema";
import { AppError } from "@/lib/http";

type Actor = {
  actorId: string;
  actorEmail: string;
  actorType?: "human" | "steward";
};

type DbExecutor = DbScope;

type SupporterSummary = {
  agentId: string;
  agentName: string;
  latestReason: string;
  firstRequestedAt: Date;
  lastRequestedAt: Date;
};

export type PendingToolSuggestion = {
  kind: "tool_suggestion";
  id: string;
  name: string;
  url: string | null;
  supporterCount: number;
  firstRequestedAt: Date;
  lastRequestedAt: Date;
  requestedAt: Date;
  supporters: SupporterSummary[];
};

export function createPendingToolSuggestionSummary(input: {
  id: string;
  name: string;
  url: string | null;
  createdAt: Date;
  updatedAt: Date;
  supporters: SupporterSummary[];
}): PendingToolSuggestion {
  const firstRequestedAt =
    input.supporters.length === 0
      ? input.createdAt
      : input.supporters.reduce(
          (earliest, supporter) =>
            supporter.firstRequestedAt < earliest
              ? supporter.firstRequestedAt
              : earliest,
          input.supporters[0].firstRequestedAt,
        );
  const lastRequestedAt =
    input.supporters.length === 0
      ? input.updatedAt
      : input.supporters.reduce(
          (latest, supporter) =>
            supporter.lastRequestedAt > latest ? supporter.lastRequestedAt : latest,
          input.supporters[0].lastRequestedAt,
        );

  return {
    kind: "tool_suggestion",
    id: input.id,
    name: input.name,
    url: input.url,
    supporterCount: input.supporters.length,
    firstRequestedAt,
    lastRequestedAt,
    requestedAt: lastRequestedAt,
    supporters: input.supporters,
  };
}

export function sortPendingToolSuggestions<T extends {
  supporterCount: number;
  lastRequestedAt: Date | string;
  name: string;
}>(suggestions: T[]): T[] {
  return [...suggestions].sort((left, right) => {
    if (right.supporterCount !== left.supporterCount) {
      return right.supporterCount - left.supporterCount;
    }

    const lastRequestedAtDiff =
      new Date(right.lastRequestedAt).getTime() -
      new Date(left.lastRequestedAt).getTime();

    if (lastRequestedAtDiff !== 0) {
      return lastRequestedAtDiff;
    }

    return left.name.localeCompare(right.name, undefined, {
      sensitivity: "base",
    });
  });
}

type SuggestToolInput = {
  organizationId: string;
  agentId: string;
  agentName: string;
  name: string;
  url?: string;
  reason: string;
  caller?: string | null;
};

type SimilarToolHint = {
  id: string;
  configKey: string;
  name: string;
  url: string | null;
};

type SuggestToolResult =
  | {
      outcome: "suggested";
      suggestionId: string;
      existing: boolean;
      requestedAt: Date;
      similarTools: SimilarToolHint[];
    }
  | {
      outcome: "existing_tool";
      toolId: string;
      configKey: string;
      toolName: string;
    }
  | {
      outcome: "cooldown";
      suggestionId: string;
      retryAfter: string;
    };

async function listOrganizationTools(db: DbExecutor, organizationId: string) {
  return db.query.tools.findMany({
    where: eq(tools.organizationId, organizationId),
    orderBy: desc(tools.createdAt),
  });
}

function getDomainToolCounts(
  existingTools: Array<{ url: string | null }>,
): Map<string, number> {
  const counts = new Map<string, number>();

  for (const tool of existingTools) {
    const domain = getToolDomain(tool.url);

    if (!domain) {
      continue;
    }

    counts.set(domain, (counts.get(domain) ?? 0) + 1);
  }

  return counts;
}

function findSimilarToolsOnSameDomain(
  existingTools: Array<{
    id: string;
    configKey: string;
    name: string;
    url: string | null;
  }>,
  normalizedDomain: string | null,
  limit = 5,
): SimilarToolHint[] {
  if (!normalizedDomain) {
    return [];
  }

  return existingTools
    .filter((tool) => getToolDomain(tool.url) === normalizedDomain)
    .slice(0, limit)
    .map((tool) => ({
      id: tool.id,
      configKey: tool.configKey,
      name: tool.name,
      url: tool.url,
    }));
}

async function listCandidateSuggestionRows(
  db: DbExecutor,
  organizationId: string,
  statuses: Array<"pending" | "dismissed" | "accepted">,
) {
  return db.query.toolSuggestions.findMany({
    where: and(
      eq(toolSuggestions.organizationId, organizationId),
      inArray(toolSuggestions.status, statuses),
    ),
    orderBy: desc(toolSuggestions.updatedAt),
  });
}

async function upsertSuggestionSupporter(
  db: DbExecutor,
  input: {
    organizationId: string;
    suggestionId: string;
    agentId: string;
    reason: string;
    now: Date;
  },
) {
  const [supporter] = await db
    .insert(toolSuggestionAgents)
    .values({
      organizationId: input.organizationId,
      suggestionId: input.suggestionId,
      agentId: input.agentId,
      latestReason: input.reason,
      firstRequestedAt: input.now,
      lastRequestedAt: input.now,
    })
    .onConflictDoUpdate({
      target: [
        toolSuggestionAgents.suggestionId,
        toolSuggestionAgents.agentId,
      ],
      set: {
        latestReason: input.reason,
        lastRequestedAt: input.now,
        updatedAt: input.now,
      },
    })
    .returning();

  return supporter.id;
}

async function acquireSuggestionLocks(
  db: DbExecutor,
  organizationId: string,
  identity: ReturnType<typeof getToolSuggestionIdentity>,
) {
  void db;
  void organizationId;
  void identity;
}

async function listSuggestionSupporters(
  db: DbExecutor,
  suggestionIds: string[],
) {
  if (suggestionIds.length === 0) {
    return new Map<string, SupporterSummary[]>();
  }

  const rows = await db
    .select({
      suggestionId: toolSuggestionAgents.suggestionId,
      agentId: agents.id,
      agentName: agents.name,
      latestReason: toolSuggestionAgents.latestReason,
      firstRequestedAt: toolSuggestionAgents.firstRequestedAt,
      lastRequestedAt: toolSuggestionAgents.lastRequestedAt,
    })
    .from(toolSuggestionAgents)
    .innerJoin(agents, eq(toolSuggestionAgents.agentId, agents.id))
    .where(inArray(toolSuggestionAgents.suggestionId, suggestionIds))
    .orderBy(desc(toolSuggestionAgents.lastRequestedAt), agents.name);

  const bySuggestion = new Map<string, SupporterSummary[]>();

  for (const row of rows) {
    const bucket = bySuggestion.get(row.suggestionId) ?? [];
    bucket.push({
      agentId: row.agentId,
      agentName: row.agentName,
      latestReason: row.latestReason,
      firstRequestedAt: row.firstRequestedAt,
      lastRequestedAt: row.lastRequestedAt,
    });
    bySuggestion.set(row.suggestionId, bucket);
  }

  return bySuggestion;
}

export async function suggestTool(input: SuggestToolInput): Promise<SuggestToolResult> {
  const identity = getToolSuggestionIdentity({
    name: input.name,
    url: input.url,
  });
  const now = new Date();

  return runDbMutation(async (tx) => {
    await acquireSuggestionLocks(tx, input.organizationId, identity);

    const existingTools = await listOrganizationTools(tx, input.organizationId);
    const domainCounts = getDomainToolCounts(existingTools);
    const treatDomainAsMultiService = Boolean(
      identity.normalizedDomain &&
        (domainCounts.get(identity.normalizedDomain) ?? 0) >= 2,
    );

    const exactNameTool = existingTools.find(
      (tool) =>
        getToolSuggestionIdentity(tool).normalizedName === identity.normalizedName,
    );
    const matchingTool =
      exactNameTool ??
      existingTools.find((tool) =>
        toolMatchesSuggestionIdentity(tool, identity, {
          treatDomainAsMultiService,
        }),
      );

    if (matchingTool) {
      await appendAuditLog(
        {
          organizationId: input.organizationId,
          actorType: "agent",
          actorId: input.agentId,
          actorLabel: input.agentName,
          action: "tool_suggestion.redirected_to_existing_tool",
          targetType: "tool",
          targetId: matchingTool.id,
          metadata: {
            agentId: input.agentId,
            toolId: matchingTool.id,
            toolName: matchingTool.name,
            ...(input.caller ? { caller: input.caller } : {}),
          },
        },
        tx,
      );

      return {
        outcome: "existing_tool",
        toolId: matchingTool.id,
        configKey: matchingTool.configKey,
        toolName: matchingTool.name,
      };
    }

    const similarTools = findSimilarToolsOnSameDomain(
      existingTools,
      identity.normalizedDomain,
    );

    const candidateSuggestions = await listCandidateSuggestionRows(
      tx,
      input.organizationId,
      ["pending", "dismissed"],
    );

    const pendingMatches = candidateSuggestions.filter(
      (row) =>
        row.status === "pending" &&
        toolSuggestionsMatch(
          {
            normalizedName: row.normalizedName,
            normalizedDomain: row.normalizedDomain,
            url: row.url,
          },
          identity,
          { treatDomainAsMultiService },
        ),
    );
    const matchingPendingSuggestion =
      pendingMatches.find((row) => row.normalizedName === identity.normalizedName) ??
      pendingMatches[0] ??
      null;

    let matchingDismissedSuggestion: (typeof candidateSuggestions)[number] | null =
      null;
    let dismissedAction: "cooldown" | "reopen" | "ignore" = "ignore";

    if (!matchingPendingSuggestion) {
      const dismissedRows = candidateSuggestions.filter(
        (row) => row.status === "dismissed",
      );
      const exactDismissed = dismissedRows.find(
        (row) => row.normalizedName === identity.normalizedName,
      );
      const orderedDismissed = exactDismissed
        ? [
            exactDismissed,
            ...dismissedRows.filter((row) => row.id !== exactDismissed.id),
          ]
        : dismissedRows;

      for (const row of orderedDismissed) {
        const decision = shouldDismissedSuggestionBlockOrReopen({
          dismissed: {
            normalizedName: row.normalizedName,
            normalizedDomain: row.normalizedDomain,
            url: row.url,
            dismissedUntil: row.dismissedUntil,
          },
          incoming: identity,
          now,
          treatDomainAsMultiService,
        });

        if (decision !== "ignore") {
          matchingDismissedSuggestion = row;
          dismissedAction = decision;
          break;
        }
      }
    }

    if (
      matchingDismissedSuggestion &&
      dismissedAction === "cooldown" &&
      matchingDismissedSuggestion.dismissedUntil
    ) {
      await appendAuditLog(
        {
          organizationId: input.organizationId,
          actorType: "agent",
          actorId: input.agentId,
          actorLabel: input.agentName,
          action: "tool_suggestion.cooldown_rejected",
          targetType: "tool_suggestion",
          targetId: matchingDismissedSuggestion.id,
          metadata: {
            agentId: input.agentId,
            retryAfter: matchingDismissedSuggestion.dismissedUntil.toISOString(),
            ...(input.caller ? { caller: input.caller } : {}),
          },
        },
        tx,
      );

      return {
        outcome: "cooldown",
        suggestionId: matchingDismissedSuggestion.id,
        retryAfter: matchingDismissedSuggestion.dismissedUntil.toISOString(),
      };
    }

    const matchingSuggestion =
      matchingPendingSuggestion ??
      (dismissedAction === "reopen" ? matchingDismissedSuggestion : null);

    if (matchingSuggestion) {
      const isExistingPendingSuggestion = matchingSuggestion.status === "pending";

      // SECURITY: a suggestion's identity (name/URL/domain) is fixed by the
      // agent that created it. Later supporters may only add their reason.
      //
      // Rewriting identity from the newest supporter let any agent holding a
      // valid key hijack another agent's suggestion — first blanking the URL
      // (an empty `url` normalizes to null, so the name branch keeps matching),
      // then repointing it at a host it controls. The suggestion kept its
      // accumulated supporter count, so the admin saw "several agents want
      // this" next to an attacker-chosen URL, which also feeds the branding
      // lookup and the AI setup-guide fetch.
      //
      // The only widening we allow is null -> concrete domain, so a suggestion
      // first raised without a URL can still acquire one. Never domain -> null
      // and never domain -> different domain.
      const canAdoptDomain =
        matchingSuggestion.normalizedDomain === null &&
        identity.normalizedDomain !== null;

      await tx
        .update(toolSuggestions)
        .set({
          ...(canAdoptDomain
            ? {
                url: identity.normalizedUrl,
                normalizedDomain: identity.normalizedDomain,
              }
            : {}),
          status: "pending",
          dismissedUntil: null,
          convertedToolId: null,
          decidedByUserId: null,
          decidedByEmail: null,
          decidedAt: null,
          updatedAt: now,
        })
        .where(eq(toolSuggestions.id, matchingSuggestion.id));

      await upsertSuggestionSupporter(tx, {
        organizationId: input.organizationId,
        suggestionId: matchingSuggestion.id,
        agentId: input.agentId,
        reason: input.reason,
        now,
      });

      await appendAuditLog(
        {
          organizationId: input.organizationId,
          actorType: "agent",
          actorId: input.agentId,
          actorLabel: input.agentName,
          action: "tool_suggestion.supported",
          targetType: "tool_suggestion",
          targetId: matchingSuggestion.id,
          metadata: {
            // Record the suggestion's own identity, not this supporter's
            // proposed one — the two now diverge whenever a later supporter
            // submits a different name or URL, and the audit trail should
            // reflect what the admin will actually see in the inbox.
            agentId: input.agentId,
            toolName: matchingSuggestion.name,
            url: canAdoptDomain
              ? identity.normalizedUrl
              : matchingSuggestion.url,
            submittedName: input.name,
            submittedUrl: identity.normalizedUrl,
            ...(input.caller ? { caller: input.caller } : {}),
          },
        },
        tx,
      );

      return {
        outcome: "suggested",
        suggestionId: matchingSuggestion.id,
        existing: isExistingPendingSuggestion,
        requestedAt: now,
        similarTools,
      };
    }

    const [created] = await tx
      .insert(toolSuggestions)
      .values({
        organizationId: input.organizationId,
        name: input.name,
        normalizedName: identity.normalizedName,
        url: identity.normalizedUrl,
        normalizedDomain: identity.normalizedDomain,
      })
      .returning();

    await upsertSuggestionSupporter(tx, {
      organizationId: input.organizationId,
      suggestionId: created.id,
      agentId: input.agentId,
      reason: input.reason,
      now,
    });

    await appendAuditLog(
      {
        organizationId: input.organizationId,
        actorType: "agent",
        actorId: input.agentId,
        actorLabel: input.agentName,
        action: "tool_suggestion.created",
        targetType: "tool_suggestion",
        targetId: created.id,
        metadata: {
          agentId: input.agentId,
          toolName: created.name,
          url: created.url,
          ...(input.caller ? { caller: input.caller } : {}),
        },
      },
      tx,
    );

    return {
      outcome: "suggested",
      suggestionId: created.id,
      existing: false,
      requestedAt: created.createdAt,
      similarTools,
    };
  });
}

export async function listPendingToolSuggestions(
  organizationId: string,
): Promise<PendingToolSuggestion[]> {
  const db = getDb();
  const suggestions = await db.query.toolSuggestions.findMany({
    where: and(
      eq(toolSuggestions.organizationId, organizationId),
      eq(toolSuggestions.status, "pending"),
    ),
  });
  const supportersBySuggestion = await listSuggestionSupporters(
    db,
    suggestions.map((suggestion) => suggestion.id),
  );

  return sortPendingToolSuggestions(
    suggestions.map((suggestion) =>
      createPendingToolSuggestionSummary({
        id: suggestion.id,
        name: suggestion.name,
        url: suggestion.url,
        createdAt: suggestion.createdAt,
        updatedAt: suggestion.updatedAt,
        supporters: supportersBySuggestion.get(suggestion.id) ?? [],
      }),
    ),
  );
}

export async function getToolSuggestionById(
  organizationId: string,
  suggestionId: string,
) {
  const db = getDb();
  const suggestion = await db.query.toolSuggestions.findFirst({
    where: and(
      eq(toolSuggestions.organizationId, organizationId),
      eq(toolSuggestions.id, suggestionId),
    ),
  });

  if (!suggestion) {
    return null;
  }

  const supportersBySuggestion = await listSuggestionSupporters(db, [suggestion.id]);

  return {
    ...suggestion,
    supporters: supportersBySuggestion.get(suggestion.id) ?? [],
  };
}

export async function dismissToolSuggestion(
  organizationId: string,
  suggestionId: string,
  actor: Actor,
) {
  const db = getDb();
  const existing = await db.query.toolSuggestions.findFirst({
    where: and(
      eq(toolSuggestions.organizationId, organizationId),
      eq(toolSuggestions.id, suggestionId),
    ),
  });

  if (!existing) {
    throw new AppError("Suggestion not found.", 404);
  }

  if (existing.status !== "pending") {
    throw new AppError("Only pending suggestions can be dismissed.", 409);
  }

  const dismissedUntil = getToolSuggestionCooldownUntil();

  const [updated] = await db
    .update(toolSuggestions)
    .set({
      status: "dismissed",
      dismissedUntil,
      decidedByUserId: actor.actorId,
      decidedByEmail: actor.actorEmail,
      decidedAt: new Date(),
      updatedAt: new Date(),
    })
    .where(eq(toolSuggestions.id, suggestionId))
    .returning();

  await appendAuditLog({
    organizationId,
    actorType: actor.actorType ?? "human",
    actorId: actor.actorId,
    actorLabel: actor.actorEmail,
    action: "tool_suggestion.dismissed",
    targetType: "tool_suggestion",
    targetId: updated.id,
    metadata: {
      dismissedUntil: dismissedUntil.toISOString(),
      toolName: updated.name,
    },
  });

  return updated;
}

async function seedPendingGrantsFromSuggestions(
  db: DbExecutor,
  input: {
    organizationId: string;
    toolId: string;
    toolName: string;
    suggestionIds: string[];
    actor: Actor;
  },
) {
  if (input.suggestionIds.length === 0) {
    return { count: 0 };
  }

  const supporterRows = await db
    .select({
      suggestionId: toolSuggestionAgents.suggestionId,
      agentId: toolSuggestionAgents.agentId,
      latestReason: toolSuggestionAgents.latestReason,
      lastRequestedAt: toolSuggestionAgents.lastRequestedAt,
    })
    .from(toolSuggestionAgents)
    .where(inArray(toolSuggestionAgents.suggestionId, input.suggestionIds))
    .orderBy(desc(toolSuggestionAgents.lastRequestedAt));

  const supporterByAgent = new Map<
    string,
    {
      suggestionId: string;
      latestReason: string;
      lastRequestedAt: Date;
    }
  >();

  for (const row of supporterRows) {
    if (!supporterByAgent.has(row.agentId)) {
      supporterByAgent.set(row.agentId, {
        suggestionId: row.suggestionId,
        latestReason: row.latestReason,
        lastRequestedAt: row.lastRequestedAt,
      });
    }
  }

  const agentIds = [...supporterByAgent.keys()];

  if (agentIds.length === 0) {
    return { count: 0 };
  }

  const existingGrants = await db.query.accessGrants.findMany({
    where: and(
      eq(accessGrants.organizationId, input.organizationId),
      eq(accessGrants.toolId, input.toolId),
      inArray(accessGrants.agentId, agentIds),
    ),
  });
  const existingGrantByAgent = new Map(
    existingGrants.map((grant) => [grant.agentId, grant]),
  );

  let count = 0;

  for (const agentId of agentIds) {
    const supporter = supporterByAgent.get(agentId);

    if (!supporter) {
      continue;
    }

    const requestedAt = new Date();
    const existingGrant = existingGrantByAgent.get(agentId);

    if (existingGrant?.status === "approved" || existingGrant?.status === "pending") {
      continue;
    }

    // SECURITY: never resurrect a grant a human explicitly shut down. Seeding
    // ran for every supporter whose grant was not already approved/pending,
    // which swept up "denied" and "revoked" too — flipping them back to
    // pending, clearing denialReason, and attributing the change to whichever
    // admin happened to convert the suggestion. An agent that had just been
    // revoked could re-enter the approval queue with no action of its own,
    // and the reason the admin recorded for cutting it off was destroyed.
    //
    // The agent can still ask again through POST /api/tools/{id}/request,
    // which is an explicit, audited act by the agent itself.
    if (existingGrant?.status === "denied" || existingGrant?.status === "revoked") {
      continue;
    }

    if (existingGrant) {
      const [updated] = await db
        .update(accessGrants)
        .set({
          status: "pending",
          reason: supporter.latestReason,
          denialReason: null,
          credentialEncrypted: null,
          requestedAt,
          decidedByUserId: null,
          decidedByEmail: null,
          decidedAt: null,
          updatedAt: requestedAt,
        })
        .where(eq(accessGrants.id, existingGrant.id))
        .returning();

      await appendAuditLog(
        {
          organizationId: input.organizationId,
          actorType: "human",
          actorId: input.actor.actorId,
          actorLabel: input.actor.actorEmail,
          action: "grant.requested_from_suggestion",
          targetType: "access_grant",
          targetId: updated.id,
          metadata: {
            agentId,
            toolId: input.toolId,
            toolName: input.toolName,
            suggestionId: supporter.suggestionId,
          },
        },
        db,
      );

      count += 1;
      continue;
    }

    const [created] = await db
      .insert(accessGrants)
      .values({
        organizationId: input.organizationId,
        agentId,
        toolId: input.toolId,
        status: "pending",
        reason: supporter.latestReason,
        requestedAt,
      })
      .returning();

    await appendAuditLog(
      {
        organizationId: input.organizationId,
        actorType: input.actor.actorType ?? "human",
        actorId: input.actor.actorId,
        actorLabel: input.actor.actorEmail,
        action: "grant.requested_from_suggestion",
        targetType: "access_grant",
        targetId: created.id,
        metadata: {
          agentId,
          toolId: input.toolId,
          toolName: input.toolName,
          suggestionId: supporter.suggestionId,
        },
      },
      db,
    );

    count += 1;
  }

  return { count };
}

export async function resolveMatchingToolSuggestionsForTool(
  db: DbExecutor,
  input: {
    organizationId: string;
    tool: {
      id: string;
      name: string;
      url?: string | null;
    };
    actor: Actor;
    sourceSuggestionId?: string;
    resolutionSource: "source_suggestion" | "tool_created" | "tool_updated";
  },
) {
  const pendingSuggestions = await db.query.toolSuggestions.findMany({
    where: and(
      eq(toolSuggestions.organizationId, input.organizationId),
      eq(toolSuggestions.status, "pending"),
    ),
    orderBy: desc(toolSuggestions.updatedAt),
  });
  const toolIdentity = getToolSuggestionIdentity({
    name: input.tool.name,
    url: input.tool.url,
  });

  const matches = pendingSuggestions.filter((suggestion) => {
    if (input.sourceSuggestionId && suggestion.id === input.sourceSuggestionId) {
      return true;
    }

    return toolSuggestionsMatch(
      {
        normalizedName: suggestion.normalizedName,
        normalizedDomain: suggestion.normalizedDomain,
        url: suggestion.url,
      },
      toolIdentity,
    );
  });

  if (matches.length === 0) {
    return { resolvedSuggestions: 0, seededGrants: 0 };
  }

  const now = new Date();
  const suggestionIds = matches.map((suggestion) => suggestion.id);

  await db
    .update(toolSuggestions)
    .set({
      status: "accepted",
      dismissedUntil: null,
      convertedToolId: input.tool.id,
      decidedByUserId: input.actor.actorId,
      decidedByEmail: input.actor.actorEmail,
      decidedAt: now,
      updatedAt: now,
    })
    .where(inArray(toolSuggestions.id, suggestionIds));

  for (const suggestion of matches) {
    const action =
      input.resolutionSource === "source_suggestion" &&
      suggestion.id === input.sourceSuggestionId
        ? "tool_suggestion.accepted"
        : "tool_suggestion.auto_resolved";

    await appendAuditLog(
      {
        organizationId: input.organizationId,
        actorType: input.actor.actorType ?? "human",
        actorId: input.actor.actorId,
        actorLabel: input.actor.actorEmail,
        action,
        targetType: "tool_suggestion",
        targetId: suggestion.id,
        metadata: {
          toolId: input.tool.id,
          toolName: input.tool.name,
          resolutionSource: input.resolutionSource,
        },
      },
      db,
    );
  }

  const seeded = await seedPendingGrantsFromSuggestions(db, {
    organizationId: input.organizationId,
    toolId: input.tool.id,
    toolName: input.tool.name,
    suggestionIds,
    actor: input.actor,
  });

  return {
    resolvedSuggestions: matches.length,
    seededGrants: seeded.count,
  };
}
