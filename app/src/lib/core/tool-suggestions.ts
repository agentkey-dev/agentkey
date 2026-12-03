import { createHash } from "node:crypto";

import { getToolDomain, normalizeToolUrl } from "@/lib/tool-branding";

export const TOOL_SUGGESTION_COOLDOWN_HOURS = 24;

// Shared cloud consoles, identity portals, developer hubs, and multi-app hosts
// where organizations routinely hold multiple distinct credentials under one hostname.
const MULTI_SERVICE_TOOL_DOMAINS = new Set([
  "accounts.google.com",
  "admin.google.com",
  "admin.microsoft.com",
  "api.inngest.com",
  "api.slack.com",
  "app.inngest.com",
  "app.nango.dev",
  "app.netlify.com",
  "app.supabase.com",
  "appstoreconnect.apple.com",
  "auth0.com",
  "aws.amazon.com",
  "cloud.google.com",
  "cloudflare.com",
  "console.aws.amazon.com",
  "console.cloud.google.com",
  "console.neon.tech",
  "dash.cloudflare.com",
  "dashboard.render.com",
  "dashboard.stripe.com",
  "developer.apple.com",
  "developers.google.com",
  "entra.microsoft.com",
  "fly.io",
  "github.com",
  "gitlab.com",
  "google.com",
  "login.microsoftonline.com",
  "microsoft.com",
  "neon.tech",
  "netlify.com",
  "office.com",
  "okta.com",
  "partner.microsoft.com",
  "portal.azure.com",
  "railway.app",
  "render.com",
  "script.google.com",
  "slack.com",
  "stripe.com",
  "supabase.com",
  "vercel.com",
]);

const NAME_MATCH_STOP_WORDS = new Set([
  "account",
  "admin",
  "agent",
  "api",
  "app",
  "application",
  "auth",
  "bot",
  "cloud",
  "console",
  "credential",
  "credentials",
  "dashboard",
  "dev",
  "development",
  "for",
  "internal",
  "key",
  "keys",
  "login",
  "only",
  "personal",
  "prod",
  "production",
  "read",
  "readonly",
  "service",
  "shared",
  "staging",
  "the",
  "token",
  "tool",
  "write",
]);

export type ToolIdentityInput = {
  name: string;
  url?: string | null;
};

export type ToolSuggestionIdentity = {
  normalizedName: string;
  normalizedUrl: string | null;
  normalizedDomain: string | null;
  normalizedPath: string | null;
};

export type ToolSuggestionMatchOptions = {
  treatDomainAsMultiService?: boolean;
};

export function normalizeToolSuggestionName(value: string) {
  return value
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

export function normalizeToolSuggestionPath(
  value: string | null | undefined,
): string | null {
  const normalizedUrl = normalizeToolUrl(value);

  if (!normalizedUrl) {
    return null;
  }

  try {
    const parsed = new URL(normalizedUrl);
    const cleaned = parsed.pathname.replace(/\/+/g, "/").replace(/\/+$/, "");

    return cleaned && cleaned !== "/" ? cleaned : null;
  } catch {
    return null;
  }
}

export function isMultiServiceToolDomain(
  domain: string | null | undefined,
): boolean {
  if (!domain) {
    return false;
  }

  const normalized = domain.trim().toLowerCase().replace(/^www\./, "");

  return (
    MULTI_SERVICE_TOOL_DOMAINS.has(normalized) ||
    normalized.endsWith(".console.aws.amazon.com")
  );
}

export function hasOverlappingToolNameTokens(
  leftNormalizedName: string,
  rightNormalizedName: string,
): boolean {
  const toTokens = (value: string) =>
    value
      .split(" ")
      .filter((token) => token.length >= 2 && !NAME_MATCH_STOP_WORDS.has(token));

  const leftTokens = new Set(toTokens(leftNormalizedName));

  if (leftTokens.size === 0) {
    return leftNormalizedName === rightNormalizedName;
  }

  return toTokens(rightNormalizedName).some((token) => leftTokens.has(token));
}

export function getToolSuggestionIdentity(
  input: ToolIdentityInput,
): ToolSuggestionIdentity {
  const normalizedUrl = normalizeToolUrl(input.url) ?? null;

  return {
    normalizedName: normalizeToolSuggestionName(input.name),
    normalizedUrl,
    normalizedDomain: getToolDomain(normalizedUrl) ?? null,
    normalizedPath: normalizeToolSuggestionPath(normalizedUrl),
  };
}

export function getToolSuggestionLockTokens(
  organizationId: string,
  identity: Pick<ToolSuggestionIdentity, "normalizedName" | "normalizedDomain">,
) {
  const tokens = new Set([`name:${organizationId}:${identity.normalizedName}`]);

  if (identity.normalizedDomain) {
    tokens.add(`domain:${organizationId}:${identity.normalizedDomain}`);

    const primaryDomainLabel = identity.normalizedDomain.split(".")[0]?.trim();

    if (primaryDomainLabel) {
      tokens.add(`name:${organizationId}:${primaryDomainLabel}`);
    }
  }

  return [...tokens].sort();
}

export function getToolSuggestionLockKeyParts(token: string): [number, number] {
  const digest = createHash("sha256").update(token).digest();

  return [digest.readInt32BE(0), digest.readInt32BE(4)];
}

export function toolMatchesSuggestionIdentity(
  input: ToolIdentityInput,
  identity: Pick<ToolSuggestionIdentity, "normalizedName" | "normalizedDomain"> & {
    normalizedPath?: string | null;
    url?: string | null;
  },
  options: ToolSuggestionMatchOptions = {},
) {
  const toolIdentity = getToolSuggestionIdentity(input);

  return toolSuggestionsMatch(
    toolIdentity,
    {
      normalizedName: identity.normalizedName,
      normalizedDomain: identity.normalizedDomain,
      normalizedPath:
        identity.normalizedPath !== undefined
          ? identity.normalizedPath
          : normalizeToolSuggestionPath(identity.url),
    },
    options,
  );
}

export function toolSuggestionsMatch(
  left: Pick<ToolSuggestionIdentity, "normalizedName" | "normalizedDomain"> & {
    normalizedPath?: string | null;
    url?: string | null;
  },
  right: Pick<ToolSuggestionIdentity, "normalizedName" | "normalizedDomain"> & {
    normalizedPath?: string | null;
    url?: string | null;
  },
  options: ToolSuggestionMatchOptions = {},
) {
  if (left.normalizedName === right.normalizedName) {
    return true;
  }

  if (
    !left.normalizedDomain ||
    !right.normalizedDomain ||
    left.normalizedDomain !== right.normalizedDomain
  ) {
    return false;
  }

  const leftPath =
    left.normalizedPath !== undefined
      ? left.normalizedPath
      : normalizeToolSuggestionPath(left.url);
  const rightPath =
    right.normalizedPath !== undefined
      ? right.normalizedPath
      : normalizeToolSuggestionPath(right.url);

  // Distinct non-root paths on the same host (for example separate orgs,
  // projects, or products) identify different resources unless names match.
  if (leftPath && rightPath && leftPath !== rightPath) {
    return false;
  }

  const multiService =
    options.treatDomainAsMultiService ||
    isMultiServiceToolDomain(left.normalizedDomain);

  if (multiService) {
    // On shared consoles/platforms, only match by URL when both entries target
    // the exact same non-root resource path and share meaningful name tokens.
    return Boolean(
      leftPath &&
        rightPath &&
        leftPath === rightPath &&
        hasOverlappingToolNameTokens(left.normalizedName, right.normalizedName),
    );
  }

  return true;
}

export function shouldDismissedSuggestionBlockOrReopen(input: {
  dismissed: Pick<ToolSuggestionIdentity, "normalizedName" | "normalizedDomain"> & {
    url?: string | null;
    dismissedUntil?: Date | null;
  };
  incoming: Pick<
    ToolSuggestionIdentity,
    "normalizedName" | "normalizedDomain" | "normalizedPath"
  >;
  now: Date;
  treatDomainAsMultiService?: boolean;
}): "cooldown" | "reopen" | "ignore" {
  const { dismissed, incoming, now, treatDomainAsMultiService } = input;
  const exactNameMatch = dismissed.normalizedName === incoming.normalizedName;
  const matches = toolSuggestionsMatch(dismissed, incoming, {
    treatDomainAsMultiService,
  });

  if (!matches) {
    return "ignore";
  }

  const inCooldown = Boolean(
    dismissed.dismissedUntil && dismissed.dismissedUntil > now,
  );

  if (inCooldown) {
    // Enforce cooldown for the exact same name, or for close name variants on
    // single-service domains, while never blocking unrelated tool names.
    if (
      exactNameMatch ||
      hasOverlappingToolNameTokens(
        dismissed.normalizedName,
        incoming.normalizedName,
      )
    ) {
      return "cooldown";
    }

    return "ignore";
  }

  // Never resurrect an expired dismissed suggestion under a stale, different
  // name: only reuse the existing row when the normalized name is identical.
  return exactNameMatch ? "reopen" : "ignore";
}

export function getToolSuggestionCooldownUntil(now = new Date()) {
  return new Date(now.getTime() + TOOL_SUGGESTION_COOLDOWN_HOURS * 60 * 60 * 1000);
}
