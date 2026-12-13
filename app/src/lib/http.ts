import { NextResponse } from "next/server";
import { ZodError } from "zod";

import { getOptionalAgentCorsOrigins, getTrustedProxyCount } from "@/lib/env";
import { getAppOrigin } from "@/lib/origin";

export function assertAllowedAgentOrigin(request: Request) {
  const requestOrigin = request.headers.get("origin");
  if (!requestOrigin) {
    return;
  }

  const allowedOrigins = getOptionalAgentCorsOrigins();
  if (!allowedOrigins.includes(requestOrigin)) {
    throw new AppError(
      "Cross-origin browser requests are not allowed.",
      403,
      "Agent API calls should be made from a server or CLI, not a browser. Unset the Origin header or add the origin to AGENT_CORS_ORIGINS.",
    );
  }
}

// Cookie-authenticated mutations must come from the configured application
// origin. request.url can contain a forwarded host supplied by the caller, and
// comparing only hosts also incorrectly treats HTTP and HTTPS as one origin.
export function assertSameOriginMutation(request: Request) {
  if (!isSameOriginRequest(request, getAppOrigin())) {
    throw new AppError(
      "Cross-origin requests are not allowed on this endpoint.",
      403,
      "This endpoint only accepts same-origin requests from the AgentKey dashboard.",
    );
  }
}

export function assertAdminMutationOrigin(request: Request) {
  const authHeader = request.headers.get("authorization");
  if (authHeader?.startsWith("Bearer ")) {
    if (request.headers.get("origin")) {
      throw new AppError(
        "Cross-origin browser requests are not allowed on bearer-authenticated admin endpoints.",
        403,
        "Steward API calls must be made from a CLI or server without a browser Origin header.",
      );
    }
    return;
  }

  assertSameOriginMutation(request);
}

export class AppError extends Error {
  status: number;
  hint?: string;

  constructor(message: string, status = 400, hint?: string) {
    super(message);
    this.status = status;
    this.hint = hint;
  }
}

export function jsonError(
  message: string,
  status = 400,
  hint?: string,
  headers?: Record<string, string>,
) {
  const body: { error: string; hint?: string } = { error: message };
  if (hint) {
    body.hint = hint;
  }
  return NextResponse.json(body, {
    status,
    headers: { "Cache-Control": "no-store, private", ...headers },
  });
}

export function jsonSuccess(
  data: unknown,
  status = 200,
  headers?: Record<string, string>,
) {
  return NextResponse.json(data, {
    status,
    headers: { "Cache-Control": "no-store, private", ...headers },
  });
}

export function jsonData(
  data: unknown,
  status = 200,
  headers?: Record<string, string>,
) {
  return jsonSuccess({ data }, status, headers);
}

const textDecoder = new TextDecoder();
const AGENT_CORS_ALLOWED_HEADERS =
  "Authorization, Content-Type, X-AgentKey-Caller";
const AGENT_CORS_EXPOSED_HEADERS =
  "Retry-After, X-RateLimit-Limit, X-RateLimit-Remaining, X-RateLimit-Reset, X-RateLimit-Policy";

export const AGENT_JSON_BODY_LIMIT = 8192;
export const ADMIN_JSON_BODY_LIMIT = 65536;
export const AI_JSON_BODY_LIMIT = 65536;
export const IMPORT_BODY_LIMIT = 262144;

function getBodyLimitHint(maxBytes: number, detail?: string) {
  return `Request body exceeds ${maxBytes} bytes.${detail ? ` ${detail}` : " Reduce the payload and retry."}`;
}

function isJsonContentType(contentType: string | null) {
  if (!contentType) {
    return false;
  }

  const normalized = contentType.split(";")[0]?.trim().toLowerCase();

  return normalized === "application/json" || normalized.endsWith("+json");
}

function getContentLength(request: Request) {
  const header = request.headers.get("content-length");

  if (!header) {
    return null;
  }

  const value = Number.parseInt(header, 10);

  return Number.isFinite(value) ? value : null;
}

async function readBodyWithLimit(
  request: Request,
  maxBytes: number,
  sizeHintDetail?: string,
) {
  const contentLength = getContentLength(request);

  if (contentLength !== null && contentLength > maxBytes) {
    throw new AppError(
      "Request body is too large.",
      413,
      getBodyLimitHint(maxBytes, sizeHintDetail),
    );
  }

  if (!request.body) {
    return "";
  }

  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;

  while (true) {
    const { done, value } = await reader.read();

    if (done) {
      break;
    }

    totalBytes += value.byteLength;

    if (totalBytes > maxBytes) {
      throw new AppError(
        "Request body is too large.",
        413,
        getBodyLimitHint(maxBytes, sizeHintDetail),
      );
    }

    chunks.push(value);
  }

  if (chunks.length === 0) {
    return "";
  }

  const merged = new Uint8Array(totalBytes);
  let offset = 0;

  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }

  return textDecoder.decode(merged);
}

export async function readJsonBody<T>(
  request: Request,
  schema: { parse: (value: unknown) => T },
  maxBytes: number,
  sizeHintDetail?: string,
) {
  if (!isJsonContentType(request.headers.get("content-type"))) {
    throw new AppError(
      "Expected an application/json request body.",
      415,
      "Set Content-Type: application/json.",
    );
  }

  const rawBody = await readBodyWithLimit(request, maxBytes, sizeHintDetail);
  let parsed: unknown;

  try {
    parsed = JSON.parse(rawBody);
  } catch {
    throw new AppError("Malformed JSON request body.", 400, "Request body is not valid JSON.");
  }

  return schema.parse(parsed);
}

export function readTextBody(
  request: Request,
  maxBytes: number,
  sizeHintDetail?: string,
) {
  return readBodyWithLimit(request, maxBytes, sizeHintDetail);
}

// Only retain address-shaped values from proxy headers. These are also used
// in authentication logs and rate-limit bucket names.
function clientAddress(value: string) {
  return /^[a-f0-9:.]{1,45}$/i.test(value) && /[.:]/.test(value) ? value : null;
}

/**
 * Resolve the client IP from proxy headers.
 *
 * SECURITY: X-Forwarded-For is append-only — each proxy appends the address it
 * saw, so the RIGHTMOST entries are the trustworthy ones and everything to the
 * left is whatever the original client chose to send. Reading `split(",")[0]`
 * hands an attacker a fresh rate-limit bucket on every request simply by
 * varying a header. We index from the right by the number of proxies we
 * actually trust, and prefer platform headers that a client cannot forge.
 */
export function getClientIp(request: Request) {
  // Cloudflare overwrites this with the real peer address; not client-settable.
  const cfIp = request.headers.get("cf-connecting-ip");
  if (cfIp?.trim()) {
    return clientAddress(cfIp.trim());
  }

  const forwardedFor = request.headers.get("x-forwarded-for");
  if (forwardedFor) {
    const hops = forwardedFor
      .split(",")
      .map((hop) => hop.trim())
      .filter(Boolean);
    const trustedProxyCount = getTrustedProxyCount();
    // With N trusted proxies, the address the outermost trusted proxy observed
    // sits N entries from the right.
    const index = hops.length - trustedProxyCount;

    if (index >= 0 && index < hops.length) {
      return clientAddress(hops[index]);
    }

    // Fewer hops than expected (direct hit on the origin, or a misconfigured
    // proxy count): fall back to the rightmost entry, never the leftmost.
    if (hops.length > 0) {
      return clientAddress(hops[hops.length - 1]);
    }
  }

  return clientAddress(request.headers.get("x-real-ip")?.trim() ?? "");
}

/**
 * True only for a request the browser reports as originating from our own
 * page. Used to gate endpoints that mint or destroy a session, where the usual
 * "SameSite=Lax protects us" reasoning does not apply because the request does
 * not depend on an existing cookie.
 *
 * Sec-Fetch-Site is set by every current browser and cannot be spoofed from
 * page JS. When it is absent (a non-browser client, or a very old browser) we
 * fall back to Origin, and refuse when neither is present rather than assuming
 * the request is safe.
 */
export function isSameOriginRequest(request: Request, appOrigin: string) {
  const secFetchSite = request.headers.get("sec-fetch-site");
  const origin = request.headers.get("origin");

  if (secFetchSite && secFetchSite !== "same-origin") {
    return false;
  }

  // Never let a positive Fetch Metadata value override a conflicting Origin.
  // Both headers are browser-controlled, so any disagreement must fail closed.
  if (origin !== null) {
    return origin === appOrigin;
  }

  return secFetchSite === "same-origin";
}

export type AgentRequestMetadata = {
  ip: string | null;
  userAgent: string | null;
  caller?: string | null;
};

// Best effort for free-form audit headers. Drop the whole value, before
// truncation, so a misplaced credential cannot leave a partial value behind.
const sensitiveMetadata = /sk_(?:agent|steward)_|\b(?:bearer|basic)\s+\S+|otpauth:\/\/|(?:authorization|cookie|secret|password|token|api[_-]?key|private[_-]?key)\s*[:=]|-----BEGIN [^\r\n]*PRIVATE KEY-----/i;

function sanitizeAuditHeader(value: string | null | undefined, limit: number) {
  if (!value) {
    return null;
  }

  const cleaned = value.replace(/[\x00-\x1f\x7f]+/g, " ").trim();
  if (sensitiveMetadata.test(cleaned)) return "[redacted]";

  return cleaned.slice(0, limit) || null;
}

export function sanitizeCallerContext(value: string | null | undefined) {
  return sanitizeAuditHeader(value, 160);
}

export function getRequestMetadata(
  request: Request,
  fallbackKeyLabel?: string | null,
): AgentRequestMetadata {
  const ip = getClientIp(request);
  const userAgent = sanitizeAuditHeader(request.headers.get("user-agent"), 256);
  const headerCaller = sanitizeCallerContext(
    request.headers.get("x-agentkey-caller"),
  );
  const caller =
    headerCaller ??
    (fallbackKeyLabel
      ? sanitizeCallerContext(`key=${fallbackKeyLabel}`)
      : null);

  return caller ? { ip, userAgent, caller } : { ip, userAgent };
}

function getAllowedAgentCorsOrigin(request: Request) {
  const requestOrigin = request.headers.get("origin");

  if (!requestOrigin) {
    return null;
  }

  const allowedOrigins = getOptionalAgentCorsOrigins();

  return allowedOrigins.includes(requestOrigin) ? requestOrigin : null;
}

function applyAgentCorsHeaders(
  request: Request,
  headers: Headers,
  methods: string[],
) {
  const allowedOrigin = getAllowedAgentCorsOrigin(request);

  if (!allowedOrigin) {
    return headers;
  }

  headers.set("Access-Control-Allow-Origin", allowedOrigin);
  headers.set("Access-Control-Allow-Headers", AGENT_CORS_ALLOWED_HEADERS);
  headers.set(
    "Access-Control-Allow-Methods",
    [...new Set([...methods, "OPTIONS"])].join(", "),
  );
  headers.set("Access-Control-Expose-Headers", AGENT_CORS_EXPOSED_HEADERS);
  headers.set("Access-Control-Max-Age", "600");
  headers.append("Vary", "Origin");

  return headers;
}

export function withAgentCors(
  request: Request,
  response: Response,
  methods: string[],
) {
  applyAgentCorsHeaders(request, response.headers, methods);

  return response;
}

export function agentCorsPreflight(request: Request, methods: string[]) {
  const allowedOrigin = getAllowedAgentCorsOrigin(request);

  if (request.headers.get("origin") && !allowedOrigin) {
    return new NextResponse(null, { status: 403 });
  }

  return withAgentCors(request, new NextResponse(null, { status: 204 }), methods);
}

export function handleAgentRouteError(
  request: Request,
  error: unknown,
  methods: string[],
) {
  return withAgentCors(request, handleRouteError(error), methods);
}

export function handleRouteError(error: unknown) {
  if (
    error instanceof AppError &&
    "headers" in error &&
    typeof (error as { headers?: Record<string, string> }).headers === "object"
  ) {
    const rateLimitHeaders = (error as { headers: Record<string, string> })
      .headers;
    return jsonError(error.message, error.status, error.hint, rateLimitHeaders);
  }

  if (error instanceof AppError) {
    return jsonError(error.message, error.status, error.hint);
  }

  if (error instanceof ZodError) {
    // Strict object errors otherwise quote arbitrary submitted key names.
    const details = error.issues.map((issue) => ({
      field: issue.path.join(".") || "input",
      message: issue.code === "unrecognized_keys" ? "Unexpected field." : issue.message,
    }));
    const firstIssue = details[0];
    const field = firstIssue?.field || "input";
    return NextResponse.json(
      {
        error: `Validation error: ${firstIssue?.message ?? "invalid input"} (field: ${field}).`,
        details,
        hint: "Check the request body matches the expected format. Call GET on the same endpoint to see the schema.",
      },
      { status: 400, headers: { "Cache-Control": "no-store, private" } },
    );
  }

  // Driver errors and nested causes can include SQL parameters or whole
  // request payloads. Keep only a fixed event for correlation with request logs.
  console.error(JSON.stringify({ event: "api_internal_error" }));
  return jsonError("Internal server error.", 500);
}
