import { requireAgentRequestContext } from "@/lib/auth/agent";
import {
  ADMIN_JSON_BODY_LIMIT,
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
import {
  enrollPasskeyForAgent,
  getPasskeysForAgent,
} from "@/lib/services/passkeys";
import {
  assertValidToolIdentifier,
  enrollPasskeySchema,
} from "@/lib/validation";

export const dynamic = "force-dynamic";

const TOOL_PASSKEYS_METHODS = ["GET", "POST"] as const;

const NO_STORE_HEADERS = {
  "Cache-Control": "no-store, private",
  Pragma: "no-cache",
} as const;

export async function OPTIONS(request: Request) {
  return agentCorsPreflight(request, [...TOOL_PASSKEYS_METHODS]);
}

export async function GET(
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
    const result = await getPasskeysForAgent(
      agentContext.organizationId,
      agentContext.agentId,
      toolId,
      agentContext.agentName,
      requestMetadata,
    );

    return withAgentCors(
      request,
      jsonSuccess(
        {
          tool_id: result.toolId,
          config_key: result.configKey,
          tool_name: result.toolName,
          passkeys: result.passkeys,
          passkey_counter_endpoint: `/api/tools/${result.toolId}/passkeys/counter`,
          passkey_assert_endpoint: `/api/tools/${result.toolId}/passkeys/assert`,
        },
        200,
        rlHeaders,
      ),
      [...TOOL_PASSKEYS_METHODS],
    );
  } catch (error) {
    return handleAgentRouteError(request, error, [...TOOL_PASSKEYS_METHODS]);
  }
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
      enrollPasskeySchema,
      ADMIN_JSON_BODY_LIMIT,
    );
    const result = await enrollPasskeyForAgent(
      agentContext.organizationId,
      agentContext.agentId,
      toolId,
      parsed,
      agentContext.agentName,
      requestMetadata,
    );

    return withAgentCors(
      request,
      jsonSuccess(
        {
          tool_id: result.toolId,
          config_key: result.configKey,
          tool_name: result.toolName,
          existing: result.existing,
          passkey: result.passkey,
          passkey_counter_endpoint: `/api/tools/${result.toolId}/passkeys/counter`,
          passkey_assert_endpoint: `/api/tools/${result.toolId}/passkeys/assert`,
        },
        result.existing ? 200 : 201,
        rlHeaders,
      ),
      [...TOOL_PASSKEYS_METHODS],
    );
  } catch (error) {
    return handleAgentRouteError(request, error, [...TOOL_PASSKEYS_METHODS]);
  }
}
