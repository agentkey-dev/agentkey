import { getAdminContext, toAdminActor } from "@/lib/auth/admin";
import {
  assertAdminMutationOrigin,
  handleRouteError,
  jsonData,
  jsonError,
} from "@/lib/http";
import { enforceRateLimit } from "@/lib/ratelimit";
import { revokeAgentSubKey } from "@/lib/services/steward";
import { assertValidUuid } from "@/lib/validation";

export async function DELETE(
  request: Request,
  context: { params: Promise<{ agentId: string; keyId: string }> },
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

    const { agentId, keyId } = await context.params;
    assertValidUuid(agentId, "Agent ID");
    assertValidUuid(keyId, "Agent sub-key ID");
    const revoked = await revokeAgentSubKey(
      adminContext.organization.id,
      agentId,
      keyId,
      toAdminActor(adminContext),
    );

    return jsonData(revoked);
  } catch (error) {
    return handleRouteError(error);
  }
}
