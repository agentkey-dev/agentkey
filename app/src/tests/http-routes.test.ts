import assert from "node:assert/strict";
import test from "node:test";

import {
  AGENT_JSON_BODY_LIMIT,
  agentCorsPreflight,
  AppError,
  getClientIp,
  getRequestMetadata,
  handleAgentRouteError,
  jsonData,
  readJsonBody,
  sanitizeCallerContext,
} from "@/lib/http";
import { RateLimitError } from "@/lib/ratelimit";
import {
  assertValidToolIdentifier,
  assignToolToAgentSchema,
  requestAccessSchema,
  suggestToolInstructionSchema,
  updateAgentSchema,
  updateToolSchema,
} from "@/lib/validation";
import {
  GET as getSuggestSchema,
  OPTIONS as optionsSuggestSchema,
} from "@/app/api/tools/suggest/route";
import {
  GET as getInstructionSuggestSchema,
  OPTIONS as optionsInstructionSuggestSchema,
} from "@/app/api/tools/[toolId]/instructions/suggest/route";
import {
  GET as getRequestSchema,
  OPTIONS as optionsRequestSchema,
} from "@/app/api/tools/[toolId]/request/route";

async function assertHasSchema(response: Response) {
  const body: unknown = await response.json();
  assert.ok(body && typeof body === "object" && "schema" in body && body.schema);
}

test("readJsonBody rejects malformed JSON with a correction hint", async () => {
  const request = new Request("https://agentkey.test/api/tools/suggest", {
    method: "POST",
    headers: {
      "content-type": "application/json",
    },
    body: '{"reason": "missing quote}',
  });

  await assert.rejects(
    () => readJsonBody(request, requestAccessSchema, AGENT_JSON_BODY_LIMIT),
    (error) =>
      error instanceof AppError &&
      error.status === 400 &&
      error.hint === "Request body is not valid JSON.",
  );
});

test("readJsonBody rejects oversized payloads with the byte limit in the hint", async () => {
  const request = new Request("https://agentkey.test/api/tools/suggest", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "content-length": String(AGENT_JSON_BODY_LIMIT + 1),
    },
    body: JSON.stringify({
      reason: "x".repeat(AGENT_JSON_BODY_LIMIT),
    }),
  });

  await assert.rejects(
    () =>
      readJsonBody(
        request,
        requestAccessSchema,
        AGENT_JSON_BODY_LIMIT,
        "Shorten your reason field.",
      ),
    (error) =>
      error instanceof AppError &&
      error.status === 413 &&
      error.hint ===
        `Request body exceeds ${AGENT_JSON_BODY_LIMIT} bytes. Shorten your reason field.`,
  );
});

test("readJsonBody rejects non-json content types", async () => {
  const request = new Request("https://agentkey.test/api/tools/suggest", {
    method: "POST",
    headers: {
      "content-type": "text/plain",
    },
    body: '{"reason":"Need access"}',
  });

  await assert.rejects(
    () => readJsonBody(request, requestAccessSchema, AGENT_JSON_BODY_LIMIT),
    (error) =>
      error instanceof AppError &&
      error.status === 415 &&
      error.hint === "Set Content-Type: application/json.",
  );
});

test("jsonData wraps successful responses in a data envelope", async () => {
  const response = jsonData({ ok: true }, 201);

  assert.equal(response.status, 201);
  assert.deepEqual(await response.json(), {
    data: {
      ok: true,
    },
  });
});

test("agent CORS preflight returns allow headers for approved origins", async () => {
  const previousOrigins = process.env.AGENT_CORS_ORIGINS;
  process.env.AGENT_CORS_ORIGINS = "https://agent-ui.example.com";

  try {
    const request = new Request("https://agentkey.test/api/tools/suggest", {
      method: "OPTIONS",
      headers: {
        origin: "https://agent-ui.example.com",
      },
    });

    const response = agentCorsPreflight(request, ["GET", "POST"]);

    assert.equal(response.status, 204);
    assert.equal(
      response.headers.get("Access-Control-Allow-Origin"),
      "https://agent-ui.example.com",
    );
    assert.equal(
      response.headers.get("Access-Control-Allow-Methods"),
      "GET, POST, OPTIONS",
    );
    assert.match(
      response.headers.get("Access-Control-Expose-Headers") ?? "",
      /\bRetry-After\b/,
    );

    const rateLimited = handleAgentRouteError(
      request,
      new RateLimitError("Rate limit exceeded. Slow down and retry later.", {
        "Retry-After": "42",
        "X-RateLimit-Limit": "60",
        "X-RateLimit-Remaining": "0",
        "X-RateLimit-Reset": "1700000042000",
        "X-RateLimit-Policy": "60;w=60",
      }),
      ["GET"],
    );
    assert.equal(rateLimited.status, 429);
    assert.equal(rateLimited.headers.get("Retry-After"), "42");
    assert.match(
      rateLimited.headers.get("Access-Control-Expose-Headers") ?? "",
      /\bRetry-After\b/,
    );
  } finally {
    process.env.AGENT_CORS_ORIGINS = previousOrigins;
  }
});

test("schema discovery GET and OPTIONS handlers remain available on suggest", async () => {
  const previousOrigins = process.env.AGENT_CORS_ORIGINS;
  process.env.AGENT_CORS_ORIGINS = "https://agent-ui.example.com";

  try {
    const getRequest = new Request("https://agentkey.test/api/tools/suggest", {
      headers: {
        origin: "https://agent-ui.example.com",
      },
    });
    const getResponse = await getSuggestSchema(getRequest);

    assert.equal(getResponse.status, 200);
    await assertHasSchema(getResponse);
    assert.equal(
      getResponse.headers.get("Access-Control-Allow-Origin"),
      "https://agent-ui.example.com",
    );

    const optionsRequest = new Request(
      "https://agentkey.test/api/tools/suggest",
      {
        method: "OPTIONS",
        headers: {
          origin: "https://agent-ui.example.com",
        },
      },
    );
    const optionsResponse = await optionsSuggestSchema(optionsRequest);

    assert.equal(optionsResponse.status, 204);
    assert.equal(
      optionsResponse.headers.get("Access-Control-Allow-Methods"),
      "GET, POST, OPTIONS",
    );
  } finally {
    process.env.AGENT_CORS_ORIGINS = previousOrigins;
  }
});

test("schema discovery GET and OPTIONS handlers remain available on request", async () => {
  const previousOrigins = process.env.AGENT_CORS_ORIGINS;
  process.env.AGENT_CORS_ORIGINS = "https://agent-ui.example.com";

  try {
    const getRequest = new Request(
      "https://agentkey.test/api/tools/tool-id/request",
      {
        headers: {
          origin: "https://agent-ui.example.com",
        },
      },
    );
    const getResponse = await getRequestSchema(getRequest);

    assert.equal(getResponse.status, 200);
    await assertHasSchema(getResponse);

    const optionsRequest = new Request(
      "https://agentkey.test/api/tools/tool-id/request",
      {
        method: "OPTIONS",
        headers: {
          origin: "https://agent-ui.example.com",
        },
      },
    );
    const optionsResponse = await optionsRequestSchema(optionsRequest);

    assert.equal(optionsResponse.status, 204);
    assert.equal(
      optionsResponse.headers.get("Access-Control-Allow-Origin"),
      "https://agent-ui.example.com",
    );
  } finally {
    process.env.AGENT_CORS_ORIGINS = previousOrigins;
  }
});

test("schema discovery GET and OPTIONS handlers remain available on instruction suggest", async () => {
  const previousOrigins = process.env.AGENT_CORS_ORIGINS;
  process.env.AGENT_CORS_ORIGINS = "https://agent-ui.example.com";

  try {
    const getRequest = new Request(
      "https://agentkey.test/api/tools/tool-id/instructions/suggest",
      {
        headers: {
          origin: "https://agent-ui.example.com",
        },
      },
    );
    const getResponse = await getInstructionSuggestSchema(getRequest);

    assert.equal(getResponse.status, 200);
    await assertHasSchema(getResponse);

    const optionsRequest = new Request(
      "https://agentkey.test/api/tools/tool-id/instructions/suggest",
      {
        method: "OPTIONS",
        headers: {
          origin: "https://agent-ui.example.com",
        },
      },
    );
    const optionsResponse = await optionsInstructionSuggestSchema(optionsRequest);

    assert.equal(optionsResponse.status, 204);
    assert.equal(
      optionsResponse.headers.get("Access-Control-Allow-Origin"),
      "https://agent-ui.example.com",
    );
  } finally {
    process.env.AGENT_CORS_ORIGINS = previousOrigins;
  }
});

test("suggestToolInstructionSchema accepts notes longer than 500 characters", () => {
  const parsed = suggestToolInstructionSchema.parse({
    learned: "A".repeat(1200),
    why: "B".repeat(1200),
  });

  assert.equal(parsed.learned.length, 1200);
  assert.equal(parsed.why.length, 1200);
});


test("assignToolToAgentSchema accepts a uuid tool id and trims credential", () => {
  const parsed = assignToolToAgentSchema.parse({
    toolId: "123e4567-e89b-12d3-a456-426614174000",
    credential: "  discord_bot_token  ",
  });

  assert.deepEqual(parsed, {
    toolId: "123e4567-e89b-12d3-a456-426614174000",
    credential: "discord_bot_token",
  });
});

test("assignToolToAgentSchema rejects invalid tool ids", () => {
  const parsed = assignToolToAgentSchema.safeParse({
    toolId: "not-a-uuid",
  });

  assert.equal(parsed.success, false);
});

test("updateAgentSchema accepts trimmed name and description", () => {
  const parsed = updateAgentSchema.parse({
    name: "  Bug Bot  ",
    description: "  Tracks bugs and triages tickets.  ",
  });

  assert.deepEqual(parsed, {
    name: "Bug Bot",
    description: "Tracks bugs and triages tickets.",
  });
});

test("updateAgentSchema rejects too-short names", () => {
  const parsed = updateAgentSchema.safeParse({
    name: "a",
  });

  assert.equal(parsed.success, false);
});

test("updateAgentSchema rejects overlong descriptions", () => {
  const parsed = updateAgentSchema.safeParse({
    description: "x".repeat(501),
  });

  assert.equal(parsed.success, false);
});

test("client IP is taken from the trusted proxy hop, not the client-supplied one", () => {
  const previous = process.env.TRUSTED_PROXY_COUNT;
  delete process.env.TRUSTED_PROXY_COUNT; // defaults to 1 trusted proxy

  try {
    // An attacker prepends a forged address on every request to get a fresh
    // rate-limit bucket each time. With one trusted proxy in front, the real
    // peer is the entry that proxy appended — the rightmost one.
    const forged = new Request("https://agentkey.dev/api/tools", {
      headers: { "x-forwarded-for": "10.9.9.9, 203.0.113.7" },
    });
    assert.equal(getClientIp(forged), "203.0.113.7");

    const single = new Request("https://agentkey.dev/api/tools", {
      headers: { "x-forwarded-for": "203.0.113.7" },
    });
    assert.equal(getClientIp(single), "203.0.113.7");
  } finally {
    if (previous === undefined) {
      delete process.env.TRUSTED_PROXY_COUNT;
    } else {
      process.env.TRUSTED_PROXY_COUNT = previous;
    }
  }
});

test("cf-connecting-ip wins over a forgeable X-Forwarded-For", () => {
  const request = new Request("https://agentkey.dev/api/tools", {
    headers: {
      "x-forwarded-for": "10.9.9.9",
      "cf-connecting-ip": "203.0.113.7",
    },
  });

  assert.equal(getClientIp(request), "203.0.113.7");
});

test("rotating a forged X-Forwarded-For does not produce distinct rate-limit keys", () => {
  const previous = process.env.TRUSTED_PROXY_COUNT;
  delete process.env.TRUSTED_PROXY_COUNT;

  try {
    const seen = new Set<string | null>();
    for (const forged of ["10.0.0.1", "10.0.0.2", "10.0.0.3"]) {
      seen.add(
        getClientIp(
          new Request("https://agentkey.dev/api/tools", {
            headers: { "x-forwarded-for": `${forged}, 203.0.113.7` },
          }),
        ),
      );
    }

    assert.deepEqual([...seen], ["203.0.113.7"]);
  } finally {
    if (previous === undefined) {
      delete process.env.TRUSTED_PROXY_COUNT;
    } else {
      process.env.TRUSTED_PROXY_COUNT = previous;
    }
  }
});

test("getRequestMetadata sanitizes and bounds optional X-AgentKey-Caller header", () => {
  assert.equal(
    sanitizeCallerContext("  role=lane;\nscript=reader\x00  "),
    "role=lane; script=reader",
  );

  const withCaller = new Request("https://agentkey.dev/api/tools", {
    headers: {
      "cf-connecting-ip": "203.0.113.7",
      "user-agent": "node",
      "x-agentkey-caller": "  role=lane;\tscript=reader " + "x".repeat(200),
    },
  });
  const meta = getRequestMetadata(withCaller);
  assert.equal(meta.ip, "203.0.113.7");
  assert.equal(meta.userAgent, "node");
  assert.equal(meta.caller?.length, 160);
  assert.equal(meta.caller?.startsWith("role=lane; script=reader "), true);

  const withoutCaller = new Request("https://agentkey.dev/api/tools", {
    headers: { "cf-connecting-ip": "203.0.113.7" },
  });
  assert.equal("caller" in getRequestMetadata(withoutCaller), false);
});

test("updateToolSchema accepts usage guides beyond 4000 characters up to 16000", () => {
  const guide = "Step: ".repeat(1500); // 9000 chars
  const parsed = updateToolSchema.parse({ instructions: guide });
  assert.equal(parsed.instructions?.length, guide.trim().length);
  assert.equal(
    updateToolSchema.safeParse({ instructions: "x".repeat(16001) }).success,
    false,
  );
});

test("assertValidToolIdentifier accepts UUIDs and kebab-case config_key slugs while rejecting invalid paths", () => {
  for (const valid of [
    "11111111-2222-4333-8444-555555555555",
    "11111111-2222-4333-8444-555555555555".toUpperCase(),
    "linear",
    "github-enterprise",
    "postgres-readonly-2",
  ]) {
    assert.doesNotThrow(() => assertValidToolIdentifier(valid));
  }

  for (const invalid of [
    "",
    "-leading-hyphen",
    "trailing-hyphen-",
    "double--hyphen",
    "UpperCaseSlug",
    "../secret",
    "slug with spaces",
    "a".repeat(121),
  ]) {
    assert.throws(
      () => assertValidToolIdentifier(invalid),
      (error) => error instanceof AppError && error.status === 404,
    );
  }
});
