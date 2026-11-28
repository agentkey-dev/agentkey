import { getAdminContext } from "@/lib/auth/admin";
import { handleRouteError, jsonData, jsonError } from "@/lib/http";
import { enforceRateLimit } from "@/lib/ratelimit";
import { getStewardRadarSnapshot } from "@/lib/services/steward";
import { stewardRadarQuerySchema } from "@/lib/validation";

export async function GET(request: Request) {
  try {
    const context = await getAdminContext(request, "steward:read");

    if (context.kind === "signed-out") {
      return jsonError("Authentication required.", 401);
    }

    if (context.kind === "missing-org") {
      return jsonError("Select or create an organization first.", 409);
    }

    await enforceRateLimit(context.userId, context.rateLimitTier);

    const url = new URL(request.url);
    const parsed = stewardRadarQuerySchema.parse(
      Object.fromEntries(url.searchParams.entries()),
    );
    const snapshot = await getStewardRadarSnapshot(context.organization.id, {
      hours: parsed.hours,
      defaultAgentId: parsed.defaultAgentId,
    });

    return jsonData(snapshot);
  } catch (error) {
    return handleRouteError(error);
  }
}
