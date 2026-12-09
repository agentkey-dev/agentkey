import { appendAuditLog } from "@/lib/audit";
import { getCloudflareEnv } from "@/lib/db/client";
import { AppError, type AgentRequestMetadata } from "@/lib/http";

export type RateLimitTier =
  | "request"
  | "credential"
  | "read"
  | "admin"
  | "adminSecret"
  | "stewardAdmin"
  | "preauth"
  | "magicLinkIp"
  | "magicLinkEmail";

export type RateLimitAuditContext = {
  organizationId: string;
  agentId: string;
  agentName: string;
  agentKeyId?: string | null;
  keyLabel?: string | null;
  toolIdentifier?: string | null;
  requestMetadata?: AgentRequestMetadata;
};

type RateLimitPolicy = { limit: number; windowMs: number; policy: string };
type RateLimitBucketState = {
  count: number;
  windowStart: number;
  windowMs: number;
} | null | undefined;
type RateLimitD1 = Pick<D1Database, "prepare">;
type RateLimitRow = {
  count: number;
  windowStart: number;
  windowMs: number;
};

declare global {
  var __toolProvisioningRateLimitD1: RateLimitD1 | undefined;
}

const policies: Record<RateLimitTier, RateLimitPolicy> = {
  request: { limit: 10, windowMs: 60 * 60 * 1000, policy: "10;w=3600" },
  credential: { limit: 60, windowMs: 60 * 1000, policy: "60;w=60" },
  read: { limit: 120, windowMs: 60 * 1000, policy: "120;w=60" },
  admin: { limit: 30, windowMs: 60 * 1000, policy: "30;w=60" },
  adminSecret: { limit: 15, windowMs: 60 * 1000, policy: "15;w=60" },
  stewardAdmin: { limit: 300, windowMs: 60 * 1000, policy: "300;w=60" },
  preauth: { limit: 600, windowMs: 60 * 1000, policy: "600;w=60" },
  magicLinkIp: { limit: 20, windowMs: 15 * 60 * 1000, policy: "20;w=900" },
  magicLinkEmail: { limit: 5, windowMs: 15 * 60 * 1000, policy: "5;w=900" },
};

export function getAgentRateLimitSubject(agent: {
  agentId: string;
  agentKeyId?: string | null;
}) {
  return agent.agentKeyId
    ? `${agent.agentId}:key:${agent.agentKeyId}`
    : agent.agentId;
}

export function buildAgentRateLimitAudit(
  context: {
    organizationId: string;
    agentId: string;
    agentName: string;
    agentKeyId?: string | null;
    keyLabel?: string | null;
  },
  requestMetadata: AgentRequestMetadata,
  toolIdentifier?: string | null,
): RateLimitAuditContext {
  return {
    organizationId: context.organizationId,
    agentId: context.agentId,
    agentName: context.agentName,
    agentKeyId: context.agentKeyId ?? null,
    keyLabel: context.keyLabel ?? null,
    toolIdentifier: toolIdentifier ?? null,
    requestMetadata,
  };
}

function getBucketKey(subject: string, tier: RateLimitTier) {
  return `${tier}:${subject}`;
}

function getRetryAfterSeconds(
  policy: RateLimitPolicy,
  windowStart: number,
  now: number,
) {
  return Math.max(1, Math.ceil((windowStart + policy.windowMs - now) / 1000));
}

function getRateLimitHeaders(
  policy: RateLimitPolicy,
  count: number,
  windowStart: number,
  now: number,
): Record<string, string> {
  const reset = windowStart + policy.windowMs;
  const remaining = Math.max(policy.limit - count, 0);
  const headers: Record<string, string> = {
    "X-RateLimit-Limit": String(policy.limit),
    "X-RateLimit-Remaining": String(remaining),
    "X-RateLimit-Reset": String(reset),
    "X-RateLimit-Policy": policy.policy,
  };

  if (count > policy.limit) {
    headers["Retry-After"] = String(
      getRetryAfterSeconds(policy, windowStart, now),
    );
  }

  return headers;
}

function getRateLimitD1() {
  return globalThis.__toolProvisioningRateLimitD1 ?? getCloudflareEnv().DB;
}

export function getRateLimitDecision(
  existing: RateLimitBucketState,
  tier: RateLimitTier,
  now = Date.now(),
) {
  const policy = policies[tier];
  const expired =
    !existing ||
    existing.windowMs !== policy.windowMs ||
    now - existing.windowStart >= policy.windowMs;
  const count = expired ? 1 : existing.count + 1;
  const windowStart = expired ? now : existing.windowStart;
  const headers = getRateLimitHeaders(policy, count, windowStart, now);

  return {
    count,
    windowStart,
    windowMs: policy.windowMs,
    exceeded: count > policy.limit,
    headers,
  };
}

export async function enforceRateLimit(
  subject: string,
  tier: RateLimitTier,
  audit?: RateLimitAuditContext,
) {
  const now = Date.now();
  const bucketKey = getBucketKey(subject, tier);
  const policy = policies[tier];
  const row = await getRateLimitD1()
    .prepare(
      `
      insert into rate_limit_buckets
        (key, count, window_start, window_ms, updated_at)
      values
        (?1, 1, ?2, ?3, ?4)
      on conflict(key) do update set
        count = case
          when (?2 - rate_limit_buckets.window_start) >= ?3
            or rate_limit_buckets.window_ms != ?3
          then 1
          else rate_limit_buckets.count + 1
        end,
        window_start = case
          when (?2 - rate_limit_buckets.window_start) >= ?3
            or rate_limit_buckets.window_ms != ?3
          then ?2
          else rate_limit_buckets.window_start
        end,
        window_ms = ?3,
        updated_at = ?4
      returning
        count,
        window_start as windowStart,
        window_ms as windowMs
      `,
    )
    .bind(bucketKey, now, policy.windowMs, now)
    .first<RateLimitRow>();

  if (!row) {
    throw new AppError("Rate limit update failed.", 500);
  }

  const count = Number(row.count);
  const windowStart = Number(row.windowStart);
  const headers = getRateLimitHeaders(policy, count, windowStart, now);

  if (count > policy.limit) {
    if (count === policy.limit + 1 && audit) {
      const retryAfterSeconds = getRetryAfterSeconds(policy, windowStart, now);
      try {
        await appendAuditLog({
          organizationId: audit.organizationId,
          actorType: "agent",
          actorId: audit.agentId,
          actorLabel: audit.agentName,
          action: "rate_limit.exceeded",
          targetType: audit.toolIdentifier ? "tool" : "agent",
          targetId: audit.toolIdentifier ?? audit.agentId,
          metadata: {
            tier,
            limit: policy.limit,
            windowMs: policy.windowMs,
            retryAfterSeconds,
            ...(audit.agentKeyId ? { agentKeyId: audit.agentKeyId } : {}),
            ...(audit.keyLabel ? { keyLabel: audit.keyLabel } : {}),
            ...(audit.toolIdentifier
              ? { toolIdentifier: audit.toolIdentifier }
              : {}),
            ...(audit.requestMetadata ?? {}),
          },
        });
      } catch {
        // Never allow a secondary audit failure to mask rate-limit enforcement.
      }
    }

    throw new RateLimitError(
      "Rate limit exceeded. Slow down and retry later.",
      headers,
    );
  }

  return headers;
}

export class RateLimitError extends AppError {
  headers: Record<string, string>;

  constructor(message: string, headers: Record<string, string>) {
    super(message, 429, "You are making requests too quickly. Wait and retry.");
    this.headers = headers;
  }
}
