import { getAdminContext, stewardHasScope, toAdminActor } from "@/lib/auth/admin";
import {
  ADMIN_JSON_BODY_LIMIT,
  AppError,
  handleRouteError,
  jsonData,
  jsonError,
  readJsonBody,
} from "@/lib/http";
import { enforceRateLimit } from "@/lib/ratelimit";
import { createToolSchema } from "@/lib/validation";
import { createTool, listTools } from "@/lib/services/admin";

export async function GET(request: Request) {
  try {
    const context = await getAdminContext(request, "steward:read");

    if (context.kind === "signed-out") {
      return jsonError("Authentication required.", 401);
    }

    if (context.kind === "missing-org") {
      return jsonError("Select or create an organization first.", 409);
    }

    const tools = await listTools(context.organization.id);

    return jsonData(tools);
  } catch (error) {
    return handleRouteError(error);
  }
}

export async function POST(request: Request) {
  try {
    const context = await getAdminContext(request, "tools:write");

    if (context.kind === "signed-out") {
      return jsonError("Authentication required.", 401);
    }

    if (context.kind === "missing-org") {
      return jsonError("Select or create an organization first.", 409);
    }

    await enforceRateLimit(context.userId, context.rateLimitTier);

    const parsed = await readJsonBody(
      request,
      createToolSchema,
      ADMIN_JSON_BODY_LIMIT,
    );

    if (
      parsed.grantAgentIds &&
      parsed.grantAgentIds.length > 0 &&
      context.authMethod === "steward_key" &&
      !stewardHasScope(context.stewardScopes ?? [], "grants:write")
    ) {
      throw new AppError(
        "Steward key lacks required scope: grants:write.",
        403,
        "Grant 'grants:write' or '*' when creating the steward key.",
      );
    }

    const created = await createTool(
      context.organization.id,
      parsed,
      toAdminActor(context),
    );

    return jsonData(created, 201);
  } catch (error) {
    return handleRouteError(error);
  }
}
