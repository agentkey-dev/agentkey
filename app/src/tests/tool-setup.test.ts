import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

import { CredentialExpiryInput } from "@/components/dashboard/credential-expiry-input";
import { ToolCreateForm } from "@/components/dashboard/tool-create-form";
import {
  EMPTY_TOOL_SETUP_FORM,
  canContinueFromGuideStep,
  expiryDateInput,
  expiryForSave,
  getDefaultGrantAgentIds,
  getInitialToolSetupForm,
  getSuggestionAgentContext,
  normalizeGuideMarkdown,
  withCredentialMode,
} from "@/lib/tool-setup";

test("guide step requires a credential for shared tools", () => {
  assert.equal(canContinueFromGuideStep(EMPTY_TOOL_SETUP_FORM), false);
  assert.equal(
    canContinueFromGuideStep({
      ...EMPTY_TOOL_SETUP_FORM,
      credential: "lin_api_key_123",
    }),
    true,
  );
});

test("switching to per-agent clears the shared credential", () => {
  const updated = withCredentialMode(
    {
      ...EMPTY_TOOL_SETUP_FORM,
      credential: "secret-token",
      credentialExpiryDate: "2026-03-29",
    },
    "per_agent",
  );

  assert.equal(updated.credentialMode, "per_agent");
  assert.equal(updated.credential, "");
  assert.equal(updated.credentialExpiryDate, "");
  assert.equal(canContinueFromGuideStep(updated), true);
});

test("expiry changes use local end of day and preserve untouched API timestamps", (t) => {
  const previous = process.env.TZ;
  process.env.TZ = "Europe/Paris";
  t.after(() => {
    if (previous === undefined) delete process.env.TZ;
    else process.env.TZ = previous;
  });
  const original = "2026-03-28T23:15:42.113Z";
  assert.equal(expiryDateInput(original), "2026-03-29");
  assert.equal(expiryForSave("2026-03-29", original), undefined);
  assert.equal(expiryForSave("", original), null);
  assert.equal(expiryForSave(""), undefined);
  assert.equal(expiryForSave("10000-01-01", original), undefined);
  assert.equal(expiryForSave("2026-03-29"), "2026-03-29T21:59:59.999Z");
  assert.equal(expiryForSave("2026-10-25", original), "2026-10-25T22:59:59.999Z");
});

test("the expiry field explains the access cutoff and how to restore access", () => {
  const field = (date: string) => renderToStaticMarkup(createElement(CredentialExpiryInput, {
    date, onChange: () => {},
  }));
  assert.match(field(""), /blocks new requests/);
  assert.match(field("2001-01-01"), /Update or clear the date/);
  assert.match(field("2099-12-31"), /blocks new requests/);
  assert.match(field(""), /href="\/dashboard\/notifications#expiry"/);
});

test("suggestion supporter reasons become deduplicated agent context", () => {
  assert.deepEqual(
    getSuggestionAgentContext({
      id: "suggestion-1",
      name: "Linear",
      url: "https://linear.app",
      supporterCount: 3,
      firstRequestedAt: new Date("2026-03-29T10:00:00Z"),
      lastRequestedAt: new Date("2026-03-29T11:00:00Z"),
      supporters: [
        {
          agentId: "agent-1",
          agentName: "Bug Bot",
          latestReason: "Create and update issues",
          firstRequestedAt: new Date("2026-03-29T10:00:00Z"),
          lastRequestedAt: new Date("2026-03-29T10:30:00Z"),
        },
        {
          agentId: "agent-2",
          agentName: "Planning Bot",
          latestReason: "Read project boards",
          firstRequestedAt: new Date("2026-03-29T10:15:00Z"),
          lastRequestedAt: new Date("2026-03-29T11:00:00Z"),
        },
        {
          agentId: "agent-3",
          agentName: "Another Bot",
          latestReason: "Create and update issues",
          firstRequestedAt: new Date("2026-03-29T10:20:00Z"),
          lastRequestedAt: new Date("2026-03-29T10:50:00Z"),
        },
      ],
    }),
    ["Create and update issues", "Read project boards"],
  );
});

test("guide markdown normalization unwraps a fenced markdown response", () => {
  assert.equal(
    normalizeGuideMarkdown("```markdown\n# Setup\n\n1. Open settings\n```"),
    "# Setup\n\n1. Open settings",
  );
  assert.equal(normalizeGuideMarkdown("# Setup\n\n1. Open settings"), "# Setup\n\n1. Open settings");
});

test("inline grant defaults pre-select only active suggestion supporters and clear on per-agent mode", () => {
  const agents = [
    { id: "00000000-0000-4000-8000-000000000101", name: "Worker Bot", status: "active" as const },
    { id: "00000000-0000-4000-8000-000000000102", name: "Paused Bot", status: "suspended" as const },
    { id: "00000000-0000-4000-8000-000000000103", name: "Other Bot", status: "active" as const },
  ];
  const suggestion = {
    id: "00000000-0000-4000-8000-000000000201",
    name: "Status Page",
    url: "https://status.example.com",
    supporterCount: 2,
    firstRequestedAt: new Date("2026-03-29T10:00:00Z"),
    lastRequestedAt: new Date("2026-03-29T11:00:00Z"),
    supporters: [
      {
        agentId: "00000000-0000-4000-8000-000000000101",
        agentName: "Worker Bot",
        latestReason: "Inspect status page incidents",
        firstRequestedAt: new Date("2026-03-29T10:00:00Z"),
        lastRequestedAt: new Date("2026-03-29T10:30:00Z"),
      },
      {
        agentId: "00000000-0000-4000-8000-000000000102",
        agentName: "Paused Bot",
        latestReason: "Read status metrics",
        firstRequestedAt: new Date("2026-03-29T10:15:00Z"),
        lastRequestedAt: new Date("2026-03-29T10:45:00Z"),
      },
    ],
  };

  assert.deepEqual(getDefaultGrantAgentIds(agents, null), []);
  assert.deepEqual(getDefaultGrantAgentIds(agents, suggestion), [
    "00000000-0000-4000-8000-000000000101",
  ]);

  const initialized = getInitialToolSetupForm(suggestion, agents);
  assert.deepEqual(initialized.grantAgentIds, [
    "00000000-0000-4000-8000-000000000101",
  ]);
  assert.deepEqual(withCredentialMode(initialized, "per_agent").grantAgentIds, []);

  const markup = renderToStaticMarkup(
    createElement(ToolCreateForm, {
      aiDraftingEnabled: false,
      agents,
      suggestion,
      onCreated: () => {},
    }),
  );
  const grantSection = markup.slice(markup.indexOf("Grant access immediately"));
  assert.match(grantSection, /Grant access immediately/);
  assert.match(grantSection, /checked=""[^>]*><span[^>]*>Worker Bot<\/span>/);
  assert.match(grantSection, /Other Bot/);
  assert.doesNotMatch(grantSection, /Paused Bot/);
  assert.match(grantSection, /requested/);
});
