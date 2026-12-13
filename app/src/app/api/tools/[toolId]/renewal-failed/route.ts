import { TOOLS_RENEWAL_FAILED_SCHEMA } from "@/lib/api-schemas";
import { requireAgentRequestContext } from "@/lib/auth/agent";
import {
  AppError,
  agentCorsPreflight,
  assertAllowedAgentOrigin,
  getRequestMetadata,
  handleAgentRouteError,
  jsonSuccess,
  readTextBody,
  withAgentCors,
} from "@/lib/http";
import {
  buildAgentRateLimitAudit,
  enforceRateLimit,
  getAgentRateLimitSubject,
} from "@/lib/ratelimit";
import { reportRenewalFailureForAgent } from "@/lib/services/agent";
import { notifyRenewalFailure } from "@/lib/services/renewal-alert";
import { assertValidToolIdentifier } from "@/lib/validation";

const METHODS = ["GET", "POST"];

export async function GET(request: Request) {
  return withAgentCors(request, jsonSuccess({ schema: TOOLS_RENEWAL_FAILED_SCHEMA }), METHODS);
}

export async function OPTIONS(request: Request) {
  return agentCorsPreflight(request, METHODS);
}

export async function POST(
  request: Request,
  context: { params: Promise<{ toolId: string }> },
) {
  try {
    assertAllowedAgentOrigin(request);
    const { toolId } = await context.params;
    assertValidToolIdentifier(toolId);
    const agent = await requireAgentRequestContext(request);
    const metadata = getRequestMetadata(request, agent.keyLabel);
    // A provider outage must not exhaust the agent's regular access request budget.
    const headers = await enforceRateLimit(
      `renewal-failed:${getAgentRateLimitSubject(agent)}`,
      "request",
      buildAgentRateLimitAudit(agent, metadata, toolId),
    );
    if (new URL(request.url).search) {
      throw new AppError("Send the report without query parameters.");
    }
    await readTextBody(request, 0, "Omit the body and all provider details.");
    const resolvedId = await reportRenewalFailureForAgent(
      agent.organizationId,
      agent.agentId,
      toolId,
      agent.agentName,
      metadata,
      notifyRenewalFailure,
    );
    return withAgentCors(
      request,
      jsonSuccess({ tool_id: resolvedId, status: "reported" }, 200, headers),
      METHODS,
    );
  } catch (error) {
    return handleAgentRouteError(request, error, METHODS);
  }
}
