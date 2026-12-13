import type { NextRequest } from "next/server";

import { hashToken, SESSION_COOKIE_NAME } from "@/lib/auth/session";
import { getCloudflareEnv } from "@/lib/db/client";
import { AppError, assertSameOriginMutation, handleRouteError, jsonSuccess } from "@/lib/http";

// Scope both writes to the authenticated user. Never trust a user, workspace
// or session identifier in the request body. The D1 batch is atomic.
const current = `
  FROM auth_sessions s
  JOIN organization_memberships m
    ON m.user_id = s.user_id AND m.organization_id = s.selected_organization_id
  WHERE s.token_hash = ?1 AND s.revoked_at IS NULL AND s.expires_at > ?2
    AND m.role = 'admin'`;

export async function POST(request: NextRequest) {
  try {
    assertSameOriginMutation(request);
    if (request.headers.has("authorization")) {
      throw new AppError("Use your dashboard session to sign out other devices.", 403);
    }
    const token = request.cookies.get(SESSION_COOKIE_NAME)?.value;
    if (!token) throw new AppError("Sign in to continue.", 401);
    if (request.headers.get("x-agentkey-confirm") !== "sign-out-others") {
      throw new AppError("Confirm signing out other devices.", 400);
    }

    const db = getCloudflareEnv().DB;
    const hash = hashToken(token);
    const now = Date.now();
    const [active, , revoked] = await db.batch([
      db.prepare(`SELECT 1 ${current}`).bind(hash, now),
      db.prepare(`
        INSERT INTO audit_log
          (id, organization_id, actor_type, actor_id, actor_label, action, created_at)
        SELECT ?3, s.selected_organization_id, 'human', s.user_id, 'Account owner',
          'auth.other_sessions_revoked', ?2
        ${current}
        AND EXISTS (
          SELECT 1 FROM auth_sessions other WHERE other.user_id = s.user_id
            AND other.id <> s.id AND other.revoked_at IS NULL AND other.expires_at > ?2
        )
      `).bind(hash, now, crypto.randomUUID()),
      db.prepare(`
        UPDATE auth_sessions SET revoked_at = ?2, updated_at = ?2
        WHERE user_id = (SELECT s.user_id ${current})
          AND token_hash <> ?1 AND revoked_at IS NULL AND expires_at > ?2
      `).bind(hash, now),
    ]);
    if (!active.results.length) throw new AppError("Sign in to continue.", 401);
    return jsonSuccess({ revoked: revoked.meta.changes });
  } catch (error) {
    return handleRouteError(error);
  }
}
