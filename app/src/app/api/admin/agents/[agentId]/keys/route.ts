import { getAdminContext, toAdminActor } from "@/lib/auth/admin";
import {
  ADMIN_JSON_BODY_LIMIT,
  assertAdminMutationOrigin,
  handleRouteError,
  jsonData,
  jsonError,
  readJsonBody,
} from "@/lib/http";
import { enforceRateLimit } from "@/lib/ratelimit";
import { createAgentSubKey, listAgentSubKeys } from "@/lib/services/steward";
import { assertValidUuid, createAgentSubKeySchema } from "@/lib/validation";

export async function GET(
  request: Request,
  context: { params: Promise<{ agentId: string }> },
) {
  try {
    const adminContext = await getAdminContext(request, "steward:read");

    if (adminContext.kind === "signed-out") {
      return jsonError("Authentication required.", 401);
    }

    if (adminContext.kind === "missing-org") {
      return jsonError("Select or create an organization first.", 409);
    }

    const { agentId } = await context.params;
    assertValidUuid(agentId, "Agent ID");
    const subKeys = await listAgentSubKeys(adminContext.organization.id, agentId);

    return jsonData(subKeys);
  } catch (error) {
    return handleRouteError(error);
  }
}

export async function POST(
  request: Request,
  context: { params: Promise<{ agentId: string }> },
) {
  try {
    assertAdminMutationOrigin(request);
    const adminContext = await getAdminContext(request, "agents:write");

    if (adminContext.kind === "signed-out") {
      return jsonError("Authentication required.", 401);
    }

    if (adminContext.kind === "missing-org") {
      return jsonError("Select or create an organization first.", 409);
    }

    await enforceRateLimit(adminContext.userId, adminContext.rateLimitTier);

    const { agentId } = await context.params;
    assertValidUuid(agentId, "Agent ID");
    const parsed = await readJsonBody(
      request,
      createAgentSubKeySchema,
      ADMIN_JSON_BODY_LIMIT,
    );
    const created = await createAgentSubKey(
      adminContext.organization.id,
      agentId,
      parsed,
      toAdminActor(adminContext),
    );

    return jsonData(created, 201);
  } catch (error) {
    return handleRouteError(error);
  }
}
