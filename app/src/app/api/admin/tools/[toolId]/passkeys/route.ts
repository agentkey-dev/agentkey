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
import {
  createToolPasskeyForAdmin,
  listToolPasskeysForAdmin,
} from "@/lib/services/passkeys";
import { assertValidUuid, enrollPasskeySchema } from "@/lib/validation";

export async function GET(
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

    if (adminContext.authMethod === "steward_key") {
      const scopes = adminContext.stewardScopes ?? [];
      if (
        !stewardHasScope(scopes, "steward:read") &&
        !stewardHasScope(scopes, "tools:write")
      ) {
        throw new AppError(
          "Steward key lacks required scope: steward:read.",
          403,
          "Grant 'steward:read', 'tools:write', or '*' when creating the steward key.",
        );
      }
    }

    await enforceRateLimit(adminContext.userId, adminContext.rateLimitTier);

    const { toolId } = await context.params;
    assertValidUuid(toolId, "Tool ID");
    const result = await listToolPasskeysForAdmin(
      adminContext.organization.id,
      toolId,
    );

    return jsonData(result);
  } catch (error) {
    return handleRouteError(error);
  }
}

export async function POST(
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
    const parsed = await readJsonBody(
      request,
      enrollPasskeySchema,
      ADMIN_JSON_BODY_LIMIT,
    );
    const created = await createToolPasskeyForAdmin(
      adminContext.organization.id,
      toolId,
      parsed,
      toAdminActor(adminContext),
    );

    return jsonData(created, 201);
  } catch (error) {
    return handleRouteError(error);
  }
}
