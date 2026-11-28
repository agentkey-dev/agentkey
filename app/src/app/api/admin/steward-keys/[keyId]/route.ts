import { getAdminContext, toAdminActor } from "@/lib/auth/admin";
import {
  AppError,
  assertSameOriginMutation,
  handleRouteError,
  jsonData,
  jsonError,
} from "@/lib/http";
import { enforceRateLimit } from "@/lib/ratelimit";
import { revokeStewardKey } from "@/lib/services/steward";
import { assertValidUuid } from "@/lib/validation";

export async function DELETE(
  request: Request,
  context: { params: Promise<{ keyId: string }> },
) {
  try {
    assertSameOriginMutation(request);
    const adminContext = await getAdminContext();

    if (adminContext.kind === "signed-out") {
      return jsonError("Authentication required.", 401);
    }

    if (adminContext.kind === "missing-org") {
      return jsonError("Select or create an organization first.", 409);
    }

    if (adminContext.authMethod !== "session") {
      throw new AppError(
        "Steward keys can only be revoked from an authenticated human dashboard session.",
        403,
      );
    }

    await enforceRateLimit(adminContext.userId, "admin");

    const { keyId } = await context.params;
    assertValidUuid(keyId, "Steward key ID");
    const revoked = await revokeStewardKey(
      adminContext.organization.id,
      keyId,
      toAdminActor(adminContext),
    );

    return jsonData(revoked);
  } catch (error) {
    return handleRouteError(error);
  }
}
