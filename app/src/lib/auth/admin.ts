import { and, eq } from "drizzle-orm";
import { redirect } from "next/navigation";

import { hashAgentApiKey } from "@/lib/agent-keys";
import { getCurrentSession } from "@/lib/auth/session";
import { getDb } from "@/lib/db/client";
import {
  authSessions,
  organizationMemberships,
  organizations,
  stewardKeys,
  type StewardScope,
} from "@/lib/db/schema";
import { AppError, getClientIp } from "@/lib/http";
import { enforceRateLimit, type RateLimitTier } from "@/lib/ratelimit";

export function isAdminMembership(membership: { role: string }) {
  return membership.role === "admin";
}

export function stewardHasScope(
  grantedScopes: readonly StewardScope[],
  requiredScope?: StewardScope,
) {
  if (!requiredScope) {
    return true;
  }

  return grantedScopes.includes("*") || grantedScopes.includes(requiredScope);
}

export function getAdminLandingPath(context: {
  kind: "signed-out" | "missing-org" | "ready";
}): "/dashboard" | "/onboarding" | null {
  if (context.kind === "signed-out") {
    return null;
  }

  return context.kind === "ready" ? "/dashboard" : "/onboarding";
}

export type ReadyAdminContext = {
  kind: "ready";
  authMethod: "session" | "steward_key";
  actorType: "human" | "steward";
  rateLimitTier: RateLimitTier;
  userId: string;
  userEmail: string;
  organization: typeof organizations.$inferSelect;
  organizations: Array<typeof organizations.$inferSelect>;
  stewardScopes?: StewardScope[];
};

export function toAdminActor(context: Pick<ReadyAdminContext, "userId" | "userEmail" | "actorType">) {
  return {
    actorId: context.userId,
    actorEmail: context.userEmail,
    actorType: context.actorType,
  };
}

async function resolveStewardBearerContext(
  request: Request,
  token: string,
  requiredScope?: StewardScope,
): Promise<ReadyAdminContext> {
  if (request.headers.get("origin")) {
    throw new AppError(
      "Cross-origin browser requests are not allowed on bearer-authenticated admin endpoints.",
      403,
      "Steward API calls must be made from a CLI or server without a browser Origin header.",
    );
  }

  const ip = getClientIp(request) || "unknown";
  await enforceRateLimit(ip, "preauth");

  if (!token.startsWith("sk_steward_")) {
    throw new AppError(
      "Invalid steward API key.",
      401,
      "Admin API endpoints require a steward key (sk_steward_...) or an authenticated dashboard session.",
    );
  }

  const keyHash = hashAgentApiKey(token);
  const db = getDb();
  const rows = await db
    .select({
      key: stewardKeys,
      organization: organizations,
    })
    .from(stewardKeys)
    .innerJoin(
      organizations,
      eq(stewardKeys.organizationId, organizations.id),
    )
    .where(eq(stewardKeys.keyHash, keyHash))
    .limit(1);

  const match = rows[0];

  if (!match) {
    throw new AppError(
      "Invalid steward API key.",
      401,
      "This steward key was not recognized.",
    );
  }

  if (match.key.status !== "active" || match.key.revokedAt) {
    throw new AppError(
      "This steward API key has been revoked.",
      403,
      "Mint a new steward key from the AgentKey dashboard.",
    );
  }

  const scopes = Array.isArray(match.key.scopes) ? match.key.scopes : [];
  if (!stewardHasScope(scopes, requiredScope)) {
    throw new AppError(
      `Steward key lacks required scope: ${requiredScope}.`,
      403,
      `Grant '${requiredScope}' or '*' when creating the steward key.`,
    );
  }

  db.update(stewardKeys)
    .set({ lastUsedAt: new Date(), updatedAt: new Date() })
    .where(eq(stewardKeys.id, match.key.id))
    .catch(() => {});

  return {
    kind: "ready",
    authMethod: "steward_key",
    actorType: "steward",
    rateLimitTier: "stewardAdmin",
    userId: match.key.id,
    userEmail: match.key.name,
    organization: match.organization,
    organizations: [match.organization],
    stewardScopes: scopes,
  };
}

export async function getAdminContext(
  request?: Request,
  requiredScope?: StewardScope,
) {
  const authHeader = request?.headers.get("authorization");
  if (request && authHeader?.startsWith("Bearer ")) {
    const token = authHeader.slice("Bearer ".length).trim();
    return resolveStewardBearerContext(request, token, requiredScope);
  }

  const session = await getCurrentSession();

  if (!session) {
    return { kind: "signed-out" as const };
  }

  const db = getDb();
  const memberships = await db
    .select({
      organization: organizations,
      role: organizationMemberships.role,
    })
    .from(organizationMemberships)
    .innerJoin(
      organizations,
      eq(organizationMemberships.organizationId, organizations.id),
    )
    .where(
      and(
        eq(organizationMemberships.userId, session.user.id),
        eq(organizationMemberships.role, "admin"),
      ),
    );
  const adminMemberships = memberships.filter(isAdminMembership);

  if (adminMemberships.length === 0) {
    return {
      kind: "missing-org" as const,
      userId: session.user.id,
      userEmail: session.user.email,
    };
  }

  const selected =
    adminMemberships.find(
      (membership) =>
        membership.organization.id === session.session.selectedOrganizationId,
    ) ?? adminMemberships[0];

  if (selected.organization.id !== session.session.selectedOrganizationId) {
    await db
      .update(authSessions)
      .set({
        selectedOrganizationId: selected.organization.id,
        updatedAt: new Date(),
      })
      .where(
        and(
          eq(authSessions.id, session.session.id),
          eq(authSessions.userId, session.user.id),
        ),
      );
  }

  return {
    kind: "ready" as const,
    authMethod: "session" as const,
    actorType: "human" as const,
    rateLimitTier: "admin" as const,
    userId: session.user.id,
    userEmail: session.user.email,
    organization: selected.organization,
    organizations: adminMemberships.map((membership) => membership.organization),
  };
}

export async function requireDashboardContext() {
  const context = await getAdminContext();

  if (context.kind === "signed-out") {
    redirect("/sign-in");
  }

  if (context.kind === "missing-org") {
    redirect("/onboarding");
  }

  return context;
}
