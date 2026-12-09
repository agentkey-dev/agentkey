import { requireAgentRequestContext } from "@/lib/auth/agent";
import {
  AGENT_JSON_BODY_LIMIT,
  agentCorsPreflight,
  assertAllowedAgentOrigin,
  getRequestMetadata,
  handleAgentRouteError,
  jsonSuccess,
  readJsonBody,
  withAgentCors,
} from "@/lib/http";
import {
  buildAgentRateLimitAudit,
  enforceRateLimit,
  getAgentRateLimitSubject,
} from "@/lib/ratelimit";
import { syncPasskeyCounterForAgent } from "@/lib/services/passkeys";
import {
  assertValidToolIdentifier,
  syncPasskeyCounterSchema,
} from "@/lib/validation";

export const dynamic = "force-dynamic";

const TOOL_PASSKEY_COUNTER_METHODS = ["POST"] as const;

const NO_STORE_HEADERS = {
  "Cache-Control": "no-store, private",
  Pragma: "no-cache",
} as const;

export async function OPTIONS(request: Request) {
  return agentCorsPreflight(request, [...TOOL_PASSKEY_COUNTER_METHODS]);
}

export async function POST(
  request: Request,
  context: { params: Promise<{ toolId: string }> },
) {
  try {
    assertAllowedAgentOrigin(request);
    const { toolId } = await context.params;
    assertValidToolIdentifier(toolId, "Tool ID");
    const agentContext = await requireAgentRequestContext(request);
    const requestMetadata = getRequestMetadata(request, agentContext.keyLabel);
    const rlHeaders = {
      ...(await enforceRateLimit(
        getAgentRateLimitSubject(agentContext),
        "credential",
        buildAgentRateLimitAudit(agentContext, requestMetadata, toolId),
      )),
      ...NO_STORE_HEADERS,
    };
    const parsed = await readJsonBody(
      request,
      syncPasskeyCounterSchema,
      AGENT_JSON_BODY_LIMIT,
    );
    const result = await syncPasskeyCounterForAgent(
      agentContext.organizationId,
      agentContext.agentId,
      toolId,
      parsed,
      agentContext.agentName,
      requestMetadata,
    );

    return withAgentCors(
      request,
      jsonSuccess(result, 200, rlHeaders),
      [...TOOL_PASSKEY_COUNTER_METHODS],
    );
  } catch (error) {
    return handleAgentRouteError(request, error, [
      ...TOOL_PASSKEY_COUNTER_METHODS,
    ]);
  }
}
