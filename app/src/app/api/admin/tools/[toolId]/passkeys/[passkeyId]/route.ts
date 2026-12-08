import { getAdminContext, toAdminActor } from "@/lib/auth/admin";
import {
  assertAdminMutationOrigin,
  handleRouteError,
  jsonData,
  jsonError,
} from "@/lib/http";
import { enforceRateLimit } from "@/lib/ratelimit";
import { deleteToolPasskeyForAdmin } from "@/lib/services/passkeys";
import { assertValidUuid } from "@/lib/validation";

export async function DELETE(
  request: Request,
  context: { params: Promise<{ toolId: string; passkeyId: string }> },
) {
  try {
    assertAdminMutationOrigin(request);
    const adminContext = await getAdminContext(request, "tools:write");

    if (adminContext.kind === "signed-out") {
      return jsonError("Authentication required.", 401);
    }

    if (adminContext.kind === "missing-org") {
      return jsonError("Select or create an organization first.", 409);
    }

    await enforceRateLimit(adminContext.userId, adminContext.rateLimitTier);

    const { toolId, passkeyId } = await context.params;
    assertValidUuid(toolId, "Tool ID");
    assertValidUuid(passkeyId, "Passkey ID");
    const deleted = await deleteToolPasskeyForAdmin(
      adminContext.organization.id,
      toolId,
      passkeyId,
      toAdminActor(adminContext),
    );

    return jsonData(deleted);
  } catch (error) {
    return handleRouteError(error);
  }
}
