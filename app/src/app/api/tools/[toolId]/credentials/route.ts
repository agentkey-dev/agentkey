import { requireAgentRequestContext } from "@/lib/auth/agent";
import {
  agentCorsPreflight,
  AppError,
  assertAllowedAgentOrigin,
  handleAgentRouteError,
  getRequestMetadata,
  jsonSuccess,
  withAgentCors,
} from "@/lib/http";
import {
  buildAgentRateLimitAudit,
  enforceRateLimit,
  getAgentRateLimitSubject,
} from "@/lib/ratelimit";
import { getCredentialForAgent } from "@/lib/services/agent";
import { formatVendedCredentialValue } from "@/lib/totp";
import { assertValidToolIdentifier } from "@/lib/validation";

export const dynamic = "force-dynamic";

const TOOL_CREDENTIALS_METHODS = ["GET"] as const;

const NO_STORE_HEADERS = {
  "Cache-Control": "no-store, private",
  Pragma: "no-cache",
} as const;

export async function OPTIONS(request: Request) {
  return agentCorsPreflight(request, [...TOOL_CREDENTIALS_METHODS]);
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
    const views = new URL(request.url).searchParams.getAll("view");
    const view = views[0] ?? "full";
    if (views.length > 1 || (view !== "guide" && view !== "primary" && view !== "full")) {
      throw new AppError("Use one credential view (guide, primary or full).", 400);
    }
    const credential = await getCredentialForAgent(
      agentContext.organizationId,
      agentContext.agentId,
      toolId,
      agentContext.agentName,
      requestMetadata,
      view,
    );

    const credentialValue = credential.credential === undefined
      ? undefined
      : formatVendedCredentialValue(credential.authType, credential.credential);

    return withAgentCors(
      request,
      jsonSuccess(
        {
          tool_id: credential.toolId,
          config_key: credential.configKey,
          tool_name: credential.toolName,
          auth_type: credential.authType,
          ...(credential.authMetadata
            ? { auth_metadata: credential.authMetadata }
            : {}),
          credential: credentialValue,
          ...(credential.otp
            ? {
                otp: credential.otp,
                otp_endpoint: `/api/tools/${credential.toolId}/otp`,
              }
            : {}),
          ...(view !== "full"
            ? {
                view,
                ...(credential.passkeyRefs ? {
                  passkey_refs: credential.passkeyRefs,
                  passkey_assert_endpoint: `/api/tools/${credential.toolId}/passkeys/assert`,
                } : {}),
              }
            : credential.passkeys
            ? {
                passkeys: credential.passkeys,
                passkeys_endpoint: `/api/tools/${credential.toolId}/passkeys`,
                passkey_counter_endpoint: `/api/tools/${credential.toolId}/passkeys/counter`,
                passkey_assert_endpoint: `/api/tools/${credential.toolId}/passkeys/assert`,
              }
            : credential.authType === "passkey" ||
                credential.authMetadata?.secondFactor === "passkey"
              ? {
                  passkeys: [],
                  passkeys_endpoint: `/api/tools/${credential.toolId}/passkeys`,
                  passkey_counter_endpoint: `/api/tools/${credential.toolId}/passkeys/counter`,
                  passkey_assert_endpoint: `/api/tools/${credential.toolId}/passkeys/assert`,
                }
              : {}),
          instructions: credential.instructions,
          suggest_instructions_endpoint: `/api/tools/${credential.toolId}/instructions/suggest`,
        },
        200,
        rlHeaders,
      ),
      [...TOOL_CREDENTIALS_METHODS],
    );
  } catch (error) {
    return handleAgentRouteError(
      request,
      error,
      [...TOOL_CREDENTIALS_METHODS],
    );
  }
}
