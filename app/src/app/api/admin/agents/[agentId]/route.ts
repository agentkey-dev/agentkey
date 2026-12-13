import { z } from "zod";
import { getCloudflareEnv } from "@/lib/db/client";
import { changeAgentRestriction } from "@/lib/services/agent-ip";
import { getAdminContext } from "@/lib/auth/admin";
import {
  ADMIN_JSON_BODY_LIMIT,
  assertSameOriginMutation,
  handleRouteError,
  jsonData,
  jsonError,
  readJsonBody,
} from "@/lib/http";
import { enforceRateLimit } from "@/lib/ratelimit";
import { assertValidUuid, updateAgentSchema } from "@/lib/validation";
import { suspendAgent, updateAgent } from "@/lib/services/admin";

export async function PUT(
  request: Request,
  context: { params: Promise<{ agentId: string }> },
) {
  try {
    const adminContext = await getAdminContext();

    if (adminContext.kind === "signed-out") {
      return jsonError("Authentication required.", 401);
    }

    if (adminContext.kind === "missing-org") {
      return jsonError("Select or create an organization first.", 409);
    }

    await enforceRateLimit(adminContext.userId, "admin");

    const { agentId } = await context.params;
    assertValidUuid(agentId, "Agent ID");
    const parsed = await readJsonBody(
      request,
      updateAgentSchema,
      ADMIN_JSON_BODY_LIMIT,
    );
    const updated = await updateAgent(
      adminContext.organization.id,
      agentId,
      parsed,
      {
        actorId: adminContext.userId,
        actorEmail: adminContext.userEmail,
      },
    );

    return jsonData(updated);
  } catch (error) {
    return handleRouteError(error);
  }
}

export async function DELETE(
  request: Request,
  context: { params: Promise<{ agentId: string }> },
) {
  try {
    assertSameOriginMutation(request);
    const adminContext = await getAdminContext();

    if (adminContext.kind === "signed-out") {
      return jsonError("Authentication required.", 401);
    }

    if (adminContext.kind === "missing-org") {
      return jsonError("Select or create an organization first.", 409);
    }

    await enforceRateLimit(adminContext.userId, "admin");

    const { agentId } = await context.params;
    assertValidUuid(agentId, "Agent ID");
    await suspendAgent(
      adminContext.organization.id,
      agentId,
      {
        actorId: adminContext.userId,
        actorEmail: adminContext.userEmail,
      },
    );

    return jsonData({ ok: true });
  } catch (error) {
    return handleRouteError(error);
  }
}

// Only human dashboard sessions can change the network boundary.
export async function PATCH(
  request: Request,
  context: { params: Promise<{ agentId: string }> },
) {
  try {
    assertSameOriginMutation(request);
    const admin = await getAdminContext();
    if (admin.kind === "signed-out") return jsonError("Authentication required.", 401);
    if (admin.kind === "missing-org") return jsonError("Select a workspace first.", 409);
    await enforceRateLimit(admin.userId, "admin");
    const { agentId } = await context.params;
    assertValidUuid(agentId, "Agent ID");
    const input = await readJsonBody(request, z.unknown(), ADMIN_JSON_BODY_LIMIT);
    return jsonData(await changeAgentRestriction(getCloudflareEnv().DB, admin, agentId, input));
  } catch (error) {
    return handleRouteError(error);
  }
}
