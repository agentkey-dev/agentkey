import assert from "node:assert/strict";
import test from "node:test";

import {
  getToolSuggestionCooldownUntil,
  getToolSuggestionIdentity,
  getToolSuggestionLockKeyParts,
  getToolSuggestionLockTokens,
  hasOverlappingToolNameTokens,
  isMultiServiceToolDomain,
  normalizeToolSuggestionName,
  normalizeToolSuggestionPath,
  shouldDismissedSuggestionBlockOrReopen,
  toolMatchesSuggestionIdentity,
  toolSuggestionsMatch,
} from "@/lib/core/tool-suggestions";
import {
  auditLog,
  toolSuggestionAgents,
  toolSuggestions,
} from "@/lib/db/schema";
import {
  createPendingToolSuggestionSummary,
  sortPendingToolSuggestions,
  suggestTool,
} from "@/lib/services/tool-suggestions";

test("tool suggestion names are normalized for dedupe", () => {
  assert.equal(
    normalizeToolSuggestionName("  Linear, Inc.  "),
    "linear inc",
  );
  assert.equal(
    normalizeToolSuggestionName("GitHub"),
    "github",
  );
});

test("tool suggestion identity prefers normalized domain when url exists", () => {
  const suggestion = getToolSuggestionIdentity({
    name: "Linear",
    url: "linear.app",
  });

  assert.equal(suggestion.normalizedUrl, "https://linear.app/");
  assert.equal(suggestion.normalizedDomain, "linear.app");
  assert.equal(suggestion.normalizedName, "linear");
});

test("tool suggestion lock tokens overlap for name-only and domain-backed variants", () => {
  const byName = getToolSuggestionIdentity({
    name: "Linear",
  });
  const byDomain = getToolSuggestionIdentity({
    name: "Linear App",
    url: "https://linear.app",
  });

  const nameTokens = getToolSuggestionLockTokens("org-1", byName);
  const domainTokens = getToolSuggestionLockTokens("org-1", byDomain);

  assert.equal(
    nameTokens.some((token) => domainTokens.includes(token)),
    true,
  );
});

test("tool suggestion advisory lock keys are deterministic", () => {
  const [firstLeft, firstRight] = getToolSuggestionLockKeyParts(
    "name:org-1:linear",
  );
  const [secondLeft, secondRight] = getToolSuggestionLockKeyParts(
    "name:org-1:linear",
  );

  assert.equal(firstLeft, secondLeft);
  assert.equal(firstRight, secondRight);
});

test("tool suggestions match by domain before name", () => {
  assert.equal(
    toolSuggestionsMatch(
      {
        normalizedName: "linear",
        normalizedDomain: "linear.app",
      },
      {
        normalizedName: "linear issue tracker",
        normalizedDomain: "linear.app",
      },
    ),
    true,
  );

  assert.equal(
    toolSuggestionsMatch(
      {
        normalizedName: "linear",
        normalizedDomain: null,
      },
      {
        normalizedName: "linear",
        normalizedDomain: null,
      },
    ),
    true,
  );
});

test("tools can be matched against suggestion identity", () => {
  const identity = getToolSuggestionIdentity({
    name: "Linear",
    url: "https://linear.app",
  });

  assert.equal(
    toolMatchesSuggestionIdentity(
      {
        name: "Linear GraphQL",
        url: "https://linear.app",
      },
      identity,
    ),
    true,
  );

  assert.equal(
    toolMatchesSuggestionIdentity(
      {
        name: "Linear",
        url: undefined,
      },
      {
        normalizedName: "linear",
        normalizedDomain: null,
      },
    ),
    true,
  );
});

test("tool suggestion cooldown defaults to 24 hours", () => {
  const start = new Date("2026-03-29T09:00:00.000Z");
  const until = getToolSuggestionCooldownUntil(start);

  assert.equal(until.toISOString(), "2026-03-30T09:00:00.000Z");
});

test("pending suggestion summaries derive first and last request times from supporters", () => {
  const summary = createPendingToolSuggestionSummary({
    id: "suggestion-1",
    name: "Linear",
    url: "https://linear.app",
    createdAt: new Date("2026-03-28T09:00:00.000Z"),
    updatedAt: new Date("2026-03-29T09:00:00.000Z"),
    supporters: [
      {
        agentId: "agent-1",
        agentName: "Bug Bot",
        latestReason: "Track incidents in engineering.",
        firstRequestedAt: new Date("2026-03-29T10:00:00.000Z"),
        lastRequestedAt: new Date("2026-03-29T11:00:00.000Z"),
      },
      {
        agentId: "agent-2",
        agentName: "Deploy Bot",
        latestReason: "Link deploys to issues.",
        firstRequestedAt: new Date("2026-03-28T12:00:00.000Z"),
        lastRequestedAt: new Date("2026-03-29T12:30:00.000Z"),
      },
    ],
  });

  assert.equal(summary.supporterCount, 2);
  assert.equal(summary.firstRequestedAt.toISOString(), "2026-03-28T12:00:00.000Z");
  assert.equal(summary.lastRequestedAt.toISOString(), "2026-03-29T12:30:00.000Z");
  assert.equal(summary.requestedAt.toISOString(), "2026-03-29T12:30:00.000Z");
});

test("pending suggestions sort by supporter count then latest request time", () => {
  const ordered = sortPendingToolSuggestions([
    {
      supporterCount: 1,
      lastRequestedAt: "2026-03-29T12:00:00.000Z",
      name: "Gamma",
    },
    {
      supporterCount: 3,
      lastRequestedAt: "2026-03-29T11:00:00.000Z",
      name: "Beta",
    },
    {
      supporterCount: 3,
      lastRequestedAt: "2026-03-29T13:00:00.000Z",
      name: "Alpha",
    },
  ]);

  assert.deepEqual(
    ordered.map((item) => item.name),
    ["Alpha", "Beta", "Gamma"],
  );
});

test("multi-service console hosts and distinct URL paths do not falsely collide", () => {
  assert.equal(isMultiServiceToolDomain("portal.azure.com"), true);
  assert.equal(isMultiServiceToolDomain("dash.cloudflare.com"), true);
  assert.equal(isMultiServiceToolDomain("us-east-1.console.aws.amazon.com"), true);
  assert.equal(isMultiServiceToolDomain("linear.app"), false);

  assert.equal(normalizeToolSuggestionPath("https://dash.cloudflare.com/"), null);
  assert.equal(
    normalizeToolSuggestionPath("https://dash.cloudflare.com/account-123/"),
    "/account-123",
  );
  assert.equal(
    hasOverlappingToolNameTokens("azure artifact signing", "azure key vault"),
    true,
  );
  assert.equal(
    hasOverlappingToolNameTokens("worker collector credentials", "cloudflare staging account"),
    false,
  );

  // Distinct tools on a shared cloud console must not match by domain alone.
  assert.equal(
    toolSuggestionsMatch(
      {
        normalizedName: "worker collector credentials",
        normalizedDomain: "dash.cloudflare.com",
        url: "https://dash.cloudflare.com/",
      },
      {
        normalizedName: "cloudflare staging account",
        normalizedDomain: "dash.cloudflare.com",
        url: "https://dash.cloudflare.com/account-123",
      },
    ),
    false,
  );

  assert.equal(
    toolMatchesSuggestionIdentity(
      {
        name: "Azure Artifact Signing",
        url: "https://portal.azure.com/",
      },
      getToolSuggestionIdentity({
        name: "Storage Collector Credentials",
        url: "https://portal.azure.com/",
      }),
    ),
    false,
  );

  // Exact same normalized name still matches even on a multi-service host.
  assert.equal(
    toolMatchesSuggestionIdentity(
      {
        name: "Azure Artifact Signing",
        url: "https://portal.azure.com/",
      },
      getToolSuggestionIdentity({
        name: "Azure Artifact Signing",
        url: "https://portal.azure.com/",
      }),
    ),
    true,
  );

  // Distinct non-root paths on any domain do not collide when names differ.
  assert.equal(
    toolSuggestionsMatch(
      getToolSuggestionIdentity({
        name: "Metrics Alpha",
        url: "https://metrics.example.com/org-alpha",
      }),
      getToolSuggestionIdentity({
        name: "Metrics Beta",
        url: "https://metrics.example.com/org-beta",
      }),
    ),
    false,
  );

  // Empirical multi-service override protects custom domains with >=2 tools.
  assert.equal(
    toolMatchesSuggestionIdentity(
      {
        name: "Internal Billing",
        url: "https://console.example.internal/",
      },
      getToolSuggestionIdentity({
        name: "Internal Audit",
        url: "https://console.example.internal/",
      }),
      { treatDomainAsMultiService: true },
    ),
    false,
  );
});

test("dismissed suggestions enforce cooldown only for matching names and never resurrect under stale names", () => {
  const now = new Date("2026-12-03T09:00:00.000Z");
  const activeCooldown = new Date("2026-12-04T09:00:00.000Z");
  const expiredCooldown = new Date("2026-11-05T09:00:00.000Z");

  // Expired dismissed row on dash.cloudflare.com must NOT resurrect for an unrelated tool.
  assert.equal(
    shouldDismissedSuggestionBlockOrReopen({
      dismissed: {
        normalizedName: "worker collector credentials",
        normalizedDomain: "dash.cloudflare.com",
        url: "https://dash.cloudflare.com/",
        dismissedUntil: expiredCooldown,
      },
      incoming: getToolSuggestionIdentity({
        name: "Cloudflare Staging Account",
        url: "https://dash.cloudflare.com/account-123",
      }),
      now,
    }),
    "ignore",
  );

  // Even on a single-service domain, an expired dismissed row is never resurrected under a different name.
  assert.equal(
    shouldDismissedSuggestionBlockOrReopen({
      dismissed: {
        normalizedName: "acme tracker",
        normalizedDomain: "acme.example",
        url: "https://acme.example/",
        dismissedUntil: expiredCooldown,
      },
      incoming: getToolSuggestionIdentity({
        name: "Acme Billing",
        url: "https://acme.example/",
      }),
      now,
    }),
    "ignore",
  );

  // Exact same normalized name after cooldown cleanly reopens.
  assert.equal(
    shouldDismissedSuggestionBlockOrReopen({
      dismissed: {
        normalizedName: "acme tracker",
        normalizedDomain: "acme.example",
        url: "https://acme.example/",
        dismissedUntil: expiredCooldown,
      },
      incoming: getToolSuggestionIdentity({
        name: "Acme Tracker",
        url: "https://acme.example/",
      }),
      now,
    }),
    "reopen",
  );

  // Active cooldown blocks exact same name and close single-service rename variants.
  assert.equal(
    shouldDismissedSuggestionBlockOrReopen({
      dismissed: {
        normalizedName: "acme tracker",
        normalizedDomain: "acme.example",
        url: "https://acme.example/",
        dismissedUntil: activeCooldown,
      },
      incoming: getToolSuggestionIdentity({
        name: "Acme Tracker Pro",
        url: "https://acme.example/",
      }),
      now,
    }),
    "cooldown",
  );

  // Active cooldown does not block an unrelated name on a multi-service host.
  assert.equal(
    shouldDismissedSuggestionBlockOrReopen({
      dismissed: {
        normalizedName: "worker collector credentials",
        normalizedDomain: "dash.cloudflare.com",
        url: "https://dash.cloudflare.com/",
        dismissedUntil: activeCooldown,
      },
      incoming: getToolSuggestionIdentity({
        name: "Cloudflare Staging Account",
        url: "https://dash.cloudflare.com/account-123",
      }),
      now,
    }),
    "ignore",
  );
});

async function withMockDb(db: unknown, callback: () => Promise<unknown>) {
  const previousDb = globalThis.__toolProvisioningDb;
  globalThis.__toolProvisioningDb = db as never;

  try {
    return await callback();
  } finally {
    globalThis.__toolProvisioningDb = previousDb;
  }
}

function createSuggestToolMockDb(options: {
  existingTools?: Array<{
    id: string;
    configKey: string;
    name: string;
    url: string | null;
  }>;
  existingSuggestions?: Array<{
    id: string;
    name: string;
    normalizedName: string;
    url: string | null;
    normalizedDomain: string | null;
    status: "pending" | "dismissed" | "accepted";
    dismissedUntil: Date | null;
    updatedAt: Date;
  }>;
}) {
  const createdSuggestions: Array<Record<string, unknown>> = [];
  const updatedSuggestions: Array<Record<string, unknown>> = [];
  const auditEvents: Array<Record<string, unknown>> = [];

  const tx = {
    query: {
      tools: {
        findMany: async () => options.existingTools ?? [],
      },
      toolSuggestions: {
        findMany: async () => options.existingSuggestions ?? [],
      },
    },
    insert(table: unknown) {
      if (table === toolSuggestions) {
        return {
          values(values: Record<string, unknown>) {
            return {
              returning: async () => {
                const row = {
                  ...values,
                  id: `created-${createdSuggestions.length + 1}`,
                  createdAt: new Date("2026-12-03T09:00:00.000Z"),
                };
                createdSuggestions.push(row);
                return [row];
              },
            };
          },
        };
      }

      if (table === toolSuggestionAgents) {
        return {
          values() {
            return {
              onConflictDoUpdate() {
                return {
                  returning: async () => [{ id: "supporter-1" }],
                };
              },
            };
          },
        };
      }

      if (table === auditLog) {
        return {
          values: async (values: Record<string, unknown>) => {
            auditEvents.push(values);
            return [];
          },
        };
      }

      throw new Error("Unexpected insert table");
    },
    update(table: unknown) {
      if (table === toolSuggestions) {
        return {
          set(values: Record<string, unknown>) {
            return {
              where: async () => {
                updatedSuggestions.push(values);
                return [];
              },
            };
          },
        };
      }

      throw new Error("Unexpected update table");
    },
  };

  const db = {
    ...tx,
    transaction: async <T>(callback: (scope: typeof tx) => Promise<T>) =>
      callback(tx),
  };

  return { db, createdSuggestions, updatedSuggestions, auditEvents };
}

test("suggestTool creates a new suggestion instead of resurrecting an unrelated dismissed row on dash.cloudflare.com", async () => {
  const { db, createdSuggestions, updatedSuggestions, auditEvents } =
    createSuggestToolMockDb({
      existingSuggestions: [
        {
          id: "old-dismissed-1",
          name: "Worker Collector Credentials",
          normalizedName: "worker collector credentials",
          url: "https://dash.cloudflare.com/",
          normalizedDomain: "dash.cloudflare.com",
          status: "dismissed",
          dismissedUntil: new Date("2026-11-05T17:00:00.000Z"),
          updatedAt: new Date("2026-11-04T17:00:00.000Z"),
        },
      ],
    });

  await withMockDb(db, async () => {
    const result = await suggestTool({
      organizationId: "org-1",
      agentId: "agent-1",
      agentName: "Coding Agent",
      name: "Cloudflare Staging Account",
      url: "https://dash.cloudflare.com/account-123",
      reason: "Need staging Worker deploy access.",
    });

    assert.equal(result.outcome, "suggested");
    assert.equal(result.existing, false);
    assert.equal(result.suggestionId, "created-1");
    assert.deepEqual(result.similarTools, []);
    assert.equal(createdSuggestions.length, 1);
    assert.equal(createdSuggestions[0].name, "Cloudflare Staging Account");
    assert.equal(updatedSuggestions.length, 0);
    assert.equal(auditEvents[0]?.action, "tool_suggestion.created");
  });
});

test("suggestTool returns similarTools hints instead of 409 on multi-service hosts and multi-tool custom domains", async () => {
  const azureMock = createSuggestToolMockDb({
    existingTools: [
      {
        id: "tool-signing",
        configKey: "azure-artifact-signing",
        name: "Azure Artifact Signing",
        url: "https://portal.azure.com/",
      },
    ],
  });

  await withMockDb(azureMock.db, async () => {
    const result = await suggestTool({
      organizationId: "org-1",
      agentId: "agent-1",
      agentName: "Coding Agent",
      name: "Storage Collector Credentials",
      url: "https://portal.azure.com/",
      reason: "Need read-only storage diagnostics.",
    });

    assert.equal(result.outcome, "suggested");
    assert.deepEqual(result.similarTools, [
      {
        id: "tool-signing",
        configKey: "azure-artifact-signing",
        name: "Azure Artifact Signing",
        url: "https://portal.azure.com/",
      },
    ]);
  });

  const customMultiToolMock = createSuggestToolMockDb({
    existingTools: [
      {
        id: "tool-1",
        configKey: "internal-billing",
        name: "Internal Billing",
        url: "https://console.example.internal/",
      },
      {
        id: "tool-2",
        configKey: "internal-analytics",
        name: "Internal Analytics",
        url: "https://console.example.internal/",
      },
    ],
  });

  await withMockDb(customMultiToolMock.db, async () => {
    const result = await suggestTool({
      organizationId: "org-1",
      agentId: "agent-1",
      agentName: "Coding Agent",
      name: "Internal Audit",
      url: "https://console.example.internal/",
      reason: "Need audit log export access.",
    });

    assert.equal(result.outcome, "suggested");
    assert.equal(result.similarTools.length, 2);
  });
});

test("suggestTool still redirects single-service catalog matches with configKey and enforces active cooldown", async () => {
  const existingMock = createSuggestToolMockDb({
    existingTools: [
      {
        id: "tool-linear",
        configKey: "linear",
        name: "Linear GraphQL",
        url: "https://linear.app/",
      },
    ],
  });

  await withMockDb(existingMock.db, async () => {
    const result = await suggestTool({
      organizationId: "org-1",
      agentId: "agent-1",
      agentName: "Coding Agent",
      name: "Linear",
      url: "https://linear.app",
      reason: "Need issue tracker access.",
    });

    assert.deepEqual(result, {
      outcome: "existing_tool",
      toolId: "tool-linear",
      configKey: "linear",
      toolName: "Linear GraphQL",
    });
  });

  const futureCooldown = new Date(Date.now() + 6 * 60 * 60 * 1000);
  const cooldownMock = createSuggestToolMockDb({
    existingSuggestions: [
      {
        id: "dismissed-same",
        name: "Cloudflare Staging Account",
        normalizedName: "cloudflare staging account",
        url: "https://dash.cloudflare.com/account-123",
        normalizedDomain: "dash.cloudflare.com",
        status: "dismissed",
        dismissedUntil: futureCooldown,
        updatedAt: new Date(),
      },
    ],
  });

  await withMockDb(cooldownMock.db, async () => {
    const result = await suggestTool({
      organizationId: "org-1",
      agentId: "agent-1",
      agentName: "Coding Agent",
      name: "Cloudflare Staging Account",
      url: "https://dash.cloudflare.com/account-123",
      reason: "Retrying during cooldown.",
    });

    assert.equal(result.outcome, "cooldown");
    assert.equal(result.suggestionId, "dismissed-same");
  });
});
