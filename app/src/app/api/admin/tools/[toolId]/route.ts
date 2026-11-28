import { getAdminContext, stewardHasScope, toAdminActor } from "@/lib/auth/admin";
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
import { assertValidUuid, updateToolSchema } from "@/lib/validation";
import { deleteTool, updateTool } from "@/lib/services/admin";

function isGuideOnlyUpdate(parsed: ReturnType<typeof updateToolSchema.parse>) {
  return (
    parsed.name === undefined &&
    parsed.description === undefined &&
    parsed.url === undefined &&
    parsed.authType === undefined &&
    parsed.rotationPolicy === undefined &&
    parsed.authMetadata === undefined &&
    !parsed.credential &&
    !parsed.totpSecret &&
    !parsed.clearTotpSecret &&
    parsed.credentialExpiresAt === undefined
  );
}

export async function PUT(
  request: Request,
  context: { params: Promise<{ toolId: string }> },
) {
  try {
    const adminContext = await getAdminContext(request);

    if (adminContext.kind === "signed-out") {
      return jsonError("Authentication required.", 401);
    }

    if (adminContext.kind === "missing-org") {
      return jsonError("Select or create an organization first.", 409);
    }

    await enforceRateLimit(adminContext.userId, adminContext.rateLimitTier);

    const { toolId } = await context.params;
    assertValidUuid(toolId, "Tool ID");
    const parsed = await readJsonBody(
      request,
      updateToolSchema,
      ADMIN_JSON_BODY_LIMIT,
    );

    if (adminContext.authMethod === "steward_key") {
      const scopes = adminContext.stewardScopes ?? [];
      const requiredScope = isGuideOnlyUpdate(parsed)
        ? "guides:write"
        : "tools:write";
      if (
        !stewardHasScope(scopes, requiredScope) &&
        !(requiredScope === "guides:write" && stewardHasScope(scopes, "tools:write"))
      ) {
        throw new AppError(
          `Steward key lacks required scope: ${requiredScope}.`,
          403,
          `Grant '${requiredScope}' or '*' when creating the steward key.`,
        );
      }
    }

    const updated = await updateTool(
      adminContext.organization.id,
      toolId,
      parsed,
      toAdminActor(adminContext),
    );

    return jsonData(updated);
  } catch (error) {
    return handleRouteError(error);
  }
}

export async function DELETE(
  request: Request,
  context: { params: Promise<{ toolId: string }> },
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

    const { toolId } = await context.params;
    assertValidUuid(toolId, "Tool ID");
    const deleted = await deleteTool(
      adminContext.organization.id,
      toolId,
      toAdminActor(adminContext),
    );

    return jsonData({
      ok: true,
      tool_id: deleted.toolId,
      approved_revocations: deleted.approvedCount,
      pending_revocations: deleted.pendingCount,
    });
  } catch (error) {
    return handleRouteError(error);
  }
}
