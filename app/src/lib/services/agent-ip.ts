import { AppError } from "@/lib/app-error";
import { matchesRestriction, normalizeIp, restrictionChange } from "@/lib/agent-ip";

// Both statements run in the same D1 transaction. Match the displayed policy
// so a stale dashboard cannot silently undo another admin's change.
export async function changeAgentRestriction(
  db: D1Database,
  admin: { organization: { id: string }; userId: string; userEmail: string },
  agentId: string,
  input: unknown,
) {
  const { previous, restriction, confirmImpact } = restrictionChange.parse(input);
  if (restriction && !confirmImpact) {
    // Warn about shared keys and rotating IPs before applying the change.
    // Only successful reads are evidence of traffic that could be disrupted.
    const recent = await db.prepare(`
      SELECT DISTINCT json_extract(metadata, '$.ip') AS ip
      FROM audit_log INDEXED BY audit_log_organization_created_idx
      WHERE organization_id = ? AND actor_type = 'agent' AND actor_id = ?
        AND created_at >= ? AND action IN (
          'credential.vended', 'otp.vended', 'passkey.vended', 'passkey.asserted'
        )
        AND json_type(metadata, '$.ip') = 'text'
      LIMIT 256
    `).bind(admin.organization.id, agentId, Date.now() - 7 * 86400000).all<{ ip: string }>();
    // If the sample is full, an unseen network may still be affected.
    if (recent.results.length === 256 ||
        recent.results.some(row => !matchesRestriction(restriction, normalizeIp(row.ip)))) {
      return { confirmImpact: true } as const;
    }
  }
  const scope = [admin.organization.id, agentId, previous];
  const where = "organization_id = ? AND id = ? AND ip_restriction IS ?";
  const [, update] = await db.batch([
    db.prepare(`
      INSERT INTO audit_log
        (id, organization_id, actor_type, actor_id, actor_label, action,
         target_type, target_id, metadata, created_at)
      SELECT ?, organization_id, 'human', ?, ?, 'agent.ip_restriction_changed',
        'agent', id, json_object('agentId', id, 'name', name, 'previous', ip_restriction,
        'restriction', ?), ? FROM agents WHERE ${where}
    `).bind(crypto.randomUUID(), admin.userId, admin.userEmail, restriction, Date.now(), ...scope),
    db.prepare(`UPDATE agents SET ip_restriction = ? WHERE ${where}`)
      .bind(restriction, ...scope),
  ]);
  if (!update.meta.changes) {
    throw new AppError("Agent or IP restriction changed. Refresh and try again.", 409);
  }
  return { ipRestriction: restriction };
}
