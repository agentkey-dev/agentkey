import { getAdminContext } from "@/lib/auth/admin";
import {
  AGENT_JSON_BODY_LIMIT,
  AppError,
  assertSameOriginMutation,
  getRequestMetadata,
  handleRouteError,
  jsonData,
  jsonError,
  readJsonBody,
} from "@/lib/http";
import { enforceRateLimit } from "@/lib/ratelimit";
import { getLoginCredentialFieldForAdmin } from "@/lib/services/admin";
import {
  adminLoginCredentialAccessSchema,
  assertValidUuid,
} from "@/lib/validation";

export const dynamic = "force-dynamic";

const NO_STORE_SECRET_HEADERS = {
  "Cache-Control": "no-store, no-cache, must-revalidate, private",
  Pragma: "no-cache",
  Expires: "0",
} as const;

export async function POST(
  request: Request,
  context: { params: Promise<{ toolId: string }> },
) {
  try {
    if (request.headers.get("authorization")) {
      throw new AppError(
        "Bearer tokens cannot access login credentials.",
        403,
        "Sign in to the AgentKey dashboard in a browser as an organization admin.",
      );
    }

    assertSameOriginMutation(request);

    const adminContext = await getAdminContext();

    if (adminContext.kind === "signed-out") {
      return jsonError("Authentication required.", 401);
    }

    if (adminContext.kind === "missing-org") {
      return jsonError("Select or create an organization first.", 409);
    }

    if (
      adminContext.authMethod !== "session" ||
      adminContext.actorType !== "human"
    ) {
      throw new AppError(
        "Login credentials can only be accessed from an authenticated human dashboard session.",
        403,
      );
    }

    const rlHeaders = await enforceRateLimit(
      adminContext.userId,
      "adminSecret",
    );

    const { toolId } = await context.params;
    assertValidUuid(toolId, "Tool ID");

    const parsed = await readJsonBody(
      request,
      adminLoginCredentialAccessSchema,
      AGENT_JSON_BODY_LIMIT,
    );

    const requestMetadata = getRequestMetadata(request);
    const result = await getLoginCredentialFieldForAdmin(
      adminContext.organization.id,
      toolId,
      parsed,
      {
        actorId: adminContext.userId,
        actorEmail: adminContext.userEmail,
        actorType: "human",
      },
      {
        ip: requestMetadata.ip,
        userAgent: requestMetadata.userAgent,
      },
    );

    return jsonData(result, 200, {
      ...rlHeaders,
      ...NO_STORE_SECRET_HEADERS,
    });
  } catch (error) {
    return handleRouteError(error);
  }
}
