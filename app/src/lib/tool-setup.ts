import type { SuggestedToolContext, ToolAuthType, ToolCredentialMode } from "@/lib/tool-catalog";

export type ToolSetupFormState = {
  name: string;
  description: string;
  url: string;
  authType: ToolAuthType;
  credentialMode: ToolCredentialMode;
  credential: string;
  credentialExpiryDate: string;
  loginUsername: string;
  loginPassword: string;
  totpSecret: string;
  instructions: string;
  grantAgentIds: string[];
};

export const EMPTY_TOOL_SETUP_FORM: ToolSetupFormState = {
  name: "",
  description: "",
  url: "",
  authType: "api_key",
  credentialMode: "shared",
  credential: "",
  credentialExpiryDate: "",
  loginUsername: "",
  loginPassword: "",
  totpSecret: "",
  instructions: "",
  grantAgentIds: [],
};

export type ToolDraftFields = {
  name: string;
  description: string;
  authType: ToolAuthType;
  url?: string;
  instructions: string;
};

export function expiryDateInput(value: Date | string | null) {
  if (!value) return "";
  const date = new Date(value);
  const year = String(date.getFullYear()).padStart(4, "0");
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

// Keep precise API timestamps and concurrent rotations intact on unrelated saves.
// Only an explicit change sets a new local end of day or clears the cutoff.
export function expiryForSave(date: string, saved: Date | string | null = null) {
  if (date === expiryDateInput(saved)) return undefined;
  if (!date) return null;
  // A browser can emit an out-of-range year before native form validation.
  const end = new Date(`${date}T23:59:59.999`);
  return Number.isNaN(end.getTime()) ? undefined : end.toISOString();
}

export function getDefaultGrantAgentIds(
  agents: readonly { id: string; status: string }[] = [],
  suggestion?: SuggestedToolContext | null,
) {
  if (!suggestion) {
    return [];
  }

  const activeIds = new Set(
    agents.filter((agent) => agent.status === "active").map((agent) => agent.id),
  );

  return suggestion.supporters
    .map((supporter) => supporter.agentId)
    .filter(
      (agentId, index, list) =>
        activeIds.has(agentId) && list.indexOf(agentId) === index,
    );
}

export function getInitialToolSetupForm(
  suggestion?: SuggestedToolContext | null,
  agents: readonly { id: string; status: string }[] = [],
): ToolSetupFormState {
  if (!suggestion) {
    return EMPTY_TOOL_SETUP_FORM;
  }

  return {
    ...EMPTY_TOOL_SETUP_FORM,
    name: suggestion.name,
    url: suggestion.url ?? "",
    grantAgentIds: getDefaultGrantAgentIds(agents, suggestion),
  };
}

export function getSuggestionAgentContext(
  suggestion?: SuggestedToolContext | null,
) {
  if (!suggestion) {
    return [];
  }

  return suggestion.supporters
    .map((supporter) => supporter.latestReason.trim())
    .filter((reason, index, reasons) => reason.length > 0 && reasons.indexOf(reason) === index);
}

export function withCredentialMode(
  form: ToolSetupFormState,
  credentialMode: ToolCredentialMode,
): ToolSetupFormState {
  return {
    ...form,
    credentialMode,
    credential: credentialMode === "per_agent" ? "" : form.credential,
    credentialExpiryDate: credentialMode === "per_agent" ? "" : form.credentialExpiryDate,
    loginUsername: credentialMode === "per_agent" ? "" : form.loginUsername,
    loginPassword: credentialMode === "per_agent" ? "" : form.loginPassword,
    totpSecret: credentialMode === "per_agent" ? "" : form.totpSecret,
    grantAgentIds: credentialMode === "per_agent" ? [] : form.grantAgentIds,
  };
}

export function canContinueFromGuideStep(form: ToolSetupFormState) {
  if (form.credentialMode === "per_agent" || form.authType === "passkey") {
    return true;
  }

  if (form.authType === "login") {
    return (
      (form.loginUsername.trim().length > 0 &&
        form.loginPassword.trim().length > 0) ||
      form.credential.trim().length > 0
    );
  }

  return form.credential.trim().length > 0;
}

export function applyToolDraft(
  form: ToolSetupFormState,
  draft: ToolDraftFields,
): ToolSetupFormState {
  return {
    ...form,
    name: draft.name,
    description: draft.description,
    url: draft.url ?? form.url,
    authType: draft.authType,
    instructions: draft.instructions,
  };
}

export function normalizeGuideMarkdown(markdown: string) {
  const trimmed = markdown.replace(/\r/g, "").trim();

  if (!trimmed.startsWith("```")) {
    return markdown;
  }

  const withoutOpeningFence = trimmed.replace(/^```[a-zA-Z0-9_-]*\n?/, "");

  return withoutOpeningFence.replace(/\n?```[\t ]*$/, "");
}
