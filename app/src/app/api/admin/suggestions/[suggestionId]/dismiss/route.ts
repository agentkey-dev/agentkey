import { getAdminContext, toAdminActor } from "@/lib/auth/admin";
import {
  assertAdminMutationOrigin,
  handleRouteError,
  jsonData,
  jsonError,
} from "@/lib/http";
import { enforceRateLimit } from "@/lib/ratelimit";
import { dismissToolSuggestion } from "@/lib/services/tool-suggestions";
import { assertValidUuid } from "@/lib/validation";

export async function POST(
  request: Request,
  context: { params: Promise<{ suggestionId: string }> },
) {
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

    const { suggestionId } = await context.params;
    assertValidUuid(suggestionId, "Suggestion ID");
    const suggestion = await dismissToolSuggestion(
      adminContext.organization.id,
      suggestionId,
      toAdminActor(adminContext),
    );

    return jsonData(suggestion);
  } catch (error) {
    return handleRouteError(error);
  }
}
