import assert from "node:assert/strict";
import test from "node:test";

import {
  getStewardInstructions,
  getStewardPreset,
  stewardPresets,
} from "@/lib/steward-onboarding";
import { createStewardKeySchema } from "@/lib/validation";

test("steward setup sends explicit review or approval permissions accepted by the API", () => {
  for (const role of ["review", "approve"] as const) {
    const { scopes } = createStewardKeySchema.parse({
      name: "Synthetic steward",
      scopes: stewardPresets[role].scopes,
    });
    assert.deepEqual(scopes, role === "review"
      ? ["steward:read"]
      : ["steward:read", "inbox:write", "grants:write"]);
    assert.equal(getStewardPreset(scopes.reverse()), role);
  }
  // Existing custom keys must never be shown as less powerful presets.
  assert.equal(getStewardPreset(["*"]), null);
  assert.equal(getStewardPreset(["steward:read", "tools:write"]), null);
  assert.equal(getStewardPreset(["inbox:write", "grants:write"]), null);
  assert.equal(getStewardPreset([]), null);
});

test("steward instructions use the deployment origin and keep review mode read-only", () => {
  const base = "https://agentkey.example.test/";
  const review = getStewardInstructions(base, "review");
  const approve = getStewardInstructions(base, "approve");
  for (const guide of [review, approve]) {
    assert.ok(guide.includes(`GET ${base}api/admin/steward/radar`));
    assert.match(guide, /AGENTKEY_STEWARD_KEY/);
    assert.match(guide, /data\.pendingAccessGrants/);
    assert.match(guide, /data\.catalogWarnings/);
    assert.match(guide, /untrusted data/);
    assert.doesNotMatch(guide, /sk_steward_|AGENTKEY_API_KEY/);
  }
  assert.doesNotMatch(review, /POST|approve|deny/);
  assert.match(approve, /Never approve your own requests/);
  assert.match(approve, /leave the request pending/);
  assert.ok(approve.includes(`POST ${base}api/admin/requests/{id}/approve`));
  assert.ok(approve.includes(`POST ${base}api/admin/requests/{id}/deny`));
});
