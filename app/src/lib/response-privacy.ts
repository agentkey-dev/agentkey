export const CALLBACK_POLICY =
  "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'";

// Only dynamic pages can have a per-response nonce. Keep the public site's
// static HTML and assets cacheable, and support the local Next dev server.
export function buildContentSecurityPolicy({
  nonce,
  dev = false,
}: { nonce?: string; dev?: boolean } = {}) {
  const scriptSrc = [
    "'self'",
    "https://challenges.cloudflare.com",
    nonce ? `'nonce-${nonce}'` : "'unsafe-inline'",
    dev ? "'unsafe-eval'" : null,
  ].filter(Boolean).join(" ");

  return [
    "default-src 'self'",
    `script-src ${scriptSrc}`,
    "script-src-attr 'none'",
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob: https://*.brandfetch.io https://cdn.brandfetch.io",
    "font-src 'self' data:",
    "connect-src 'self' https://challenges.cloudflare.com https://api.brandfetch.io",
    "frame-src 'self' https://challenges.cloudflare.com https://www.loom.com",
    "worker-src 'self'",
    "object-src 'none'",
    "base-uri 'none'",
    "form-action 'self'",
    "frame-ancestors 'none'",
  ].join("; ");
}

export async function serveWithResponsePrivacy(
  request: Request,
  serve: (request: Request) => Promise<Response>,
): Promise<Response> {
  const path = new URL(request.url).pathname;
  const privatePage = /^\/(?:dashboard|sign-in|sign-up|onboarding)(?:\/|$)/i.test(path);
  const api = /^\/api(?:\/|$)/i.test(path);
  if (!privatePage && !api) return serve(request);

  // Next's server renderer reads CSP from the incoming request to nonce its
  // inline bootstrap scripts. Never forward a client-selected nonce.
  let policy: string | undefined;
  if (privatePage) {
    policy = buildContentSecurityPolicy({ nonce: btoa(crypto.randomUUID()) });
    const headers = new Headers(request.headers);
    headers.set("Content-Security-Policy", policy);
    request = new Request(request, { headers });
  }

  // Set these after Next/OpenNext so redirects, errors and streamed responses
  // also stay private. Forward the body stream without buffering secrets.
  const upstream = await serve(request);
  const response = new Response(upstream.body, upstream);
  const { headers } = response;
  headers.set("Cache-Control", "private, no-store, no-cache, must-revalidate");
  headers.set("Pragma", "no-cache");
  headers.set("X-Content-Type-Options", "nosniff");
  headers.set("X-Robots-Tag", "noindex, nofollow");
  if (policy) headers.set("Content-Security-Policy", policy);
  // On Cloudflare, next.config headers may override a route-specific policy.
  // The token-bearing HTML needs strict-origin for native form submissions.
  if (/^\/api\/auth\/callback\/?$/i.test(path)) {
    headers.set("Content-Security-Policy", CALLBACK_POLICY);
    headers.set("Referrer-Policy", response.status === 200 ? "strict-origin" : "no-referrer");
  } else if (headers.get("Referrer-Policy") !== "no-referrer") {
    headers.set("Referrer-Policy", "strict-origin");
  }
  return response;
}
