import assert from "node:assert/strict";
import test from "node:test";

import {
  AppError,
  getRequestMetadata,
  handleRouteError,
  sanitizeCallerContext,
} from "@/lib/http";
import { serveWithResponsePrivacy } from "@/lib/response-privacy";
import { executeBatchInboxOperations } from "@/lib/services/steward";
import { toolAuthMetadataSchema } from "@/lib/validation";

test("private page scripts receive a unique nonce and allow Turnstile", async () => {
  const policies = new Set<string>();
  for (const path of ["/sign-in", "/sign-in", "/sign-up", "/onboarding", "/dashboard/tools"]) {
    const request = new Request(`https://test.invalid${path}`, {
      headers: { "content-security-policy": "script-src 'nonce-incoming'" },
    });
    let seenPolicy = "";
    const response = await serveWithResponsePrivacy(request, async (req) => {
      seenPolicy = req.headers.get("content-security-policy") ?? "";
      return new Response("html", { headers: { "cache-control": "public" } });
    });
    const policy = response.headers.get("content-security-policy") ?? "";
    assert.equal(policy, seenPolicy);
    assert.ok(!policies.has(policy));
    policies.add(policy);
    const scripts = policy.split(";").find((rule) => rule.trim().startsWith("script-src ")) ?? "";
    assert.match(scripts, /'nonce-[A-Za-z0-9+/=]{22,}'/);
    assert.doesNotMatch(scripts, /unsafe-inline|unsafe-eval|nonce-incoming/);
    assert.match(scripts, /https:\/\/challenges\.cloudflare\.com/);
    assert.match(response.headers.get("cache-control") ?? "", /no-store/);
    assert.equal(response.headers.get("referrer-policy"), "strict-origin");
  }
});

test("Worker preserves private redirects, multiple cookies, callback CSP and streams", async () => {
  const request = new Request("https://test.invalid/api/auth/callback");
  const response = await serveWithResponsePrivacy(request, async () => {
    const headers = new Headers({
      "content-security-policy": "default-src 'self'",
      "referrer-policy": "strict-origin",
      location: "/dashboard",
    });
    headers.append("Set-Cookie", "a=1");
    headers.append("Set-Cookie", "b=2");
    return new Response(null, { status: 303, headers });
  });
  assert.equal(response.status, 303);
  assert.equal(response.headers.get("location"), "/dashboard");
  assert.deepEqual(response.headers.getSetCookie(), ["a=1", "b=2"]);
  assert.match(response.headers.get("content-security-policy") ?? "", /default-src 'none'/);
  assert.equal(response.headers.get("referrer-policy"), "no-referrer");
  assert.match(response.headers.get("cache-control") ?? "", /no-store/);

  const confirmation = await serveWithResponsePrivacy(request, async () => {
    return new Response("html", { headers: { "referrer-policy": "no-referrer" } });
  });
  assert.equal(confirmation.headers.get("referrer-policy"), "strict-origin");
  assert.match(confirmation.headers.get("content-security-policy") ?? "", /default-src 'none'/);

  const stream = new Response("body", { status: 429, headers: { "retry-after": "13" } });
  const result = await serveWithResponsePrivacy(
    new Request("https://test.invalid/api/tools"),
    async () => stream,
  );
  assert.equal(result.body, stream.body);
  assert.equal(result.status, 429);
  assert.equal(result.headers.get("retry-after"), "13");
  assert.match(result.headers.get("cache-control") ?? "", /no-store/);
  assert.equal(await result.text(), "body");
});

test("Worker leaves public asset caching unchanged", async () => {
  const request = new Request("https://test.invalid/_next/static/chunks/script.js");
  const upstream = new Response("asset", { headers: { "cache-control": "public" } });
  const result = await serveWithResponsePrivacy(request, async (req) => {
    assert.equal(req, request);
    return upstream;
  });
  assert.equal(result, upstream);
});

test("API failures never log raw exceptions, query parameters, or unrecognized key names", async (t) => {
  const log = t.mock.method(console, "error", () => {});
  const sentinel = "synthetic-private-value";
  const failure = new Error(`query parameters: ${sentinel}`, { cause: new Error(sentinel) });
  const response = handleRouteError(failure);
  assert.equal(response.status, 500);
  assert.equal((await response.text()).includes(sentinel), false);
  assert.deepEqual(log.mock.calls.map((call) => call.arguments), [
    [JSON.stringify({ event: "api_internal_error" })],
  ]);

  const parsed = toolAuthMetadataSchema.safeParse({ [sentinel]: true });
  assert.equal(parsed.success, false);
  const invalid = handleRouteError(parsed.error);
  assert.equal(invalid.status, 400);
  assert.equal((await invalid.text()).includes(sentinel), false);
});

test("redact misplaced secrets in caller, client and address headers before storing metadata", () => {
  const metadata = getRequestMetadata(new Request("https://test.invalid/api/tools", {
    headers: {
      "user-agent": "Bearer synthetic",
      "x-agentkey-caller": "test; " + "x".repeat(150) + " password=synthetic",
      "x-real-ip": "token=synthetic",
    },
  }));
  assert.deepEqual(metadata, { ip: null, caller: "[redacted]", userAgent: "[redacted]" });
  assert.equal(sanitizeCallerContext("sk_agent_synthetic"), "[redacted]");
  assert.equal(sanitizeCallerContext("sk_steward_synthetic"), "[redacted]");
  assert.equal(sanitizeCallerContext("key=deployment"), "key=deployment");
  assert.equal(getRequestMetadata(new Request("https://test.invalid", {
    headers: { "cf-connecting-ip": "2001:db8::1" },
  })).ip, "2001:db8::1");
});

test("steward batch operations retain safe errors and omit database diagnostics", async () => {
  const previous = globalThis.__toolProvisioningDb;
  const errors = [new Error("synthetic-query-data"), new AppError("Request not found.", 404)];
  globalThis.__toolProvisioningDb = {
    select() {
      throw errors.shift();
    },
  } as never;
  try {
    const result = await executeBatchInboxOperations(
      "synthetic-org",
      [
        { action: "deny_request", requestId: "test-1" },
        { action: "deny_request", requestId: "test-2" },
      ],
      { actorId: "synthetic-actor", actorEmail: "test@example.invalid" },
    );
    assert.deepEqual(result.results.map(({ status, error }) => [status, error]), [
      [500, "Operation failed."],
      [404, "Request not found."],
    ]);
  } finally {
    globalThis.__toolProvisioningDb = previous;
  }
});
