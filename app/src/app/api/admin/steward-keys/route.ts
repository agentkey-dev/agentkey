import { getAdminContext, toAdminActor } from "@/lib/auth/admin";
import {
  ADMIN_JSON_BODY_LIMIT,
  AppError,
  assertSameOriginMutation,
  handleRouteError,
  jsonData,
  jsonError,
  readJsonBody,
} from "@/lib/http";
import { enforceRateLimit } from "@/lib/ratelimit";
import { createStewardKey, listStewardKeys } from "@/lib/services/steward";
import { createStewardKeySchema } from "@/lib/validation";

export async function GET(request: Request) {
  try {
    const context = await getAdminContext(request, "steward:read");

    if (context.kind === "signed-out") {
      return jsonError("Authentication required.", 401);
    }

    if (context.kind === "missing-org") {
      return jsonError("Select or create an organization first.", 409);
    }

    const keys = await listStewardKeys(context.organization.id);
    return jsonData(keys);
  } catch (error) {
    return handleRouteError(error);
  }
}

export async function POST(request: Request) {
  try {
    assertSameOriginMutation(request);
    const context = await getAdminContext();

    if (context.kind === "signed-out") {
      return jsonError("Authentication required.", 401);
    }

    if (context.kind === "missing-org") {
      return jsonError("Select or create an organization first.", 409);
    }

    if (context.authMethod !== "session") {
      throw new AppError(
        "Steward keys can only be created from an authenticated human dashboard session.",
        403,
      );
    }

    await enforceRateLimit(context.userId, "admin");

    const parsed = await readJsonBody(
      request,
      createStewardKeySchema,
      ADMIN_JSON_BODY_LIMIT,
    );
    const created = await createStewardKey(
      context.organization.id,
      parsed,
      toAdminActor(context),
    );

    return jsonData(created, 201);
  } catch (error) {
    return handleRouteError(error);
  }
}
