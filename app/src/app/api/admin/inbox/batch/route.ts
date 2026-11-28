import {
  getAdminContext,
  stewardHasScope,
  toAdminActor,
} from "@/lib/auth/admin";
import {
  ADMIN_JSON_BODY_LIMIT,
  AppError,
  assertAdminMutationOrigin,
  handleRouteError,
  jsonData,
  jsonError,
  readJsonBody,
} from "@/lib/http";
import { enforceRateLimit } from "@/lib/ratelimit";
import { executeBatchInboxOperations } from "@/lib/services/steward";
import { batchInboxSchema } from "@/lib/validation";

export async function POST(request: Request) {
  try {
    assertAdminMutationOrigin(request);
    const adminContext = await getAdminContext(request, "inbox:write");

    if (adminContext.kind === "signed-out") {
      return jsonError("Authentication required.", 401);
    }

    if (adminContext.kind === "missing-org") {
      return jsonError("Select or create an organization first.", 409);
    }

    await enforceRateLimit(adminContext.userId, adminContext.rateLimitTier);

    const parsed = await readJsonBody(
      request,
      batchInboxSchema,
      ADMIN_JSON_BODY_LIMIT,
    );

    if (adminContext.authMethod === "steward_key") {
      const needsGrantsWrite = parsed.operations.some(
        (op) => op.action === "approve_request" || op.action === "assign_tool",
      );
      if (
        needsGrantsWrite &&
        !stewardHasScope(adminContext.stewardScopes ?? [], "grants:write")
      ) {
        throw new AppError(
          "Steward key lacks required scope: grants:write.",
          403,
          "Grant 'grants:write' or '*' when creating the steward key to approve or assign grants.",
        );
      }
    }

    const summary = await executeBatchInboxOperations(
      adminContext.organization.id,
      parsed.operations,
      toAdminActor(adminContext),
    );

    return jsonData(summary);
  } catch (error) {
    return handleRouteError(error);
  }
}
