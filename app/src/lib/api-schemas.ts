/**
 * Agent-facing API schema definitions.
 * Returned by GET handlers on POST endpoints so agents can discover the expected format.
 */

export const TOOLS_REQUEST_SCHEMA = {
  method: "POST",
  path: "/api/tools/{tool_id}/request",
  description:
    "Request access by UUID or config_key slug. An admin or delegated steward can review your request.",
  body: {
    reason: {
      type: "string",
      required: true,
      min_length: 5,
      max_length: 500,
      description:
        "Why you need this tool. Be specific — this is shown to the admin who approves or denies.",
      example:
        "I need Linear access to create and track bugs for the backend team.",
    },
  },
  responses: {
    "201": {
      description: "Request submitted",
      example: {
        request_id: "uuid",
        status: "pending",
        message: "Your request is pending review by an admin or delegated steward.",
      },
    },
    "403": {
      description: "Agent doesn't have access or is suspended",
    },
    "409": {
      description: "Agent already has access or a pending request for this tool",
    },
  },
};

export const TOOLS_SUGGEST_SCHEMA = {
  method: "POST",
  path: "/api/tools/suggest",
  description:
    "Suggest a tool that should be added to the organization's catalog. Use this when GET /api/tools doesn't contain the tool you need.",
  body: {
    name: {
      type: "string",
      required: true,
      min_length: 2,
      max_length: 120,
      description: "The tool's name (e.g., Linear, Slack, Discord).",
      example: "Linear",
    },
    url: {
      type: "string",
      required: false,
      max_length: 500,
      description:
        "The tool's website URL. Helps the admin identify and provision it.",
      example: "https://linear.app",
    },
    reason: {
      type: "string",
      required: true,
      min_length: 5,
      max_length: 500,
      description:
        "Why the organization needs this tool. Be specific — this is shown to the admin.",
      example:
        "I need an issue tracker to create and manage engineering tasks.",
    },
  },
  responses: {
    "201": {
      description:
        "Suggestion submitted (or support added to existing). Includes optional similar_tools hints when other catalog entries share the same host.",
      example: {
        suggestion_id: "uuid",
        status: "pending",
        existing: false,
        message: "Your tool suggestion has been submitted. A human admin will review it.",
        similar_tools: [
          {
            tool_id: "uuid",
            config_key: "cloud-signing",
            tool_name: "Cloud Signing",
            url: "https://portal.azure.com/",
          },
        ],
      },
    },
    "409 (existing tool)": {
      description:
        "The tool already exists in the catalog. Use POST /api/tools/{tool_id}/request instead.",
      example: {
        error: "This tool already exists in the catalog.",
        tool_id: "uuid",
        config_key: "linear",
        tool_name: "Linear",
        hint: "Call POST /api/tools/{tool_id}/request with this tool_id or config_key to request access immediately.",
      },
    },
    "409 (cooldown)": {
      description:
        "This suggestion was recently dismissed. Wait for the cooldown to expire (default: 24 hours).",
      example: {
        error: "This tool suggestion was recently dismissed.",
        retry_after: "2026-03-30T14:00:00.000Z",
        hint: "Wait for the cooldown to expire, then suggest it again if it is still needed.",
      },
    },
  },
};

export const TOOLS_CREDENTIALS_SCHEMA = {
  method: "GET",
  path: "/api/tools/{tool_id}/credentials",
  description:
    "Fetch credentials for an approved tool by UUID or config_key slug. Returns the credential, an optional live 2FA/TOTP code snapshot if configured, and a usage guide with company-specific context. Use ?view=guide for instructions and passkey references without credential fields, or ?view=primary to include the primary credential without OTP codes or passkey private keys.",
  authentication: "Authorization: Bearer <AGENTKEY_API_KEY>",
  responses: {
    "200": {
      description: "Credential vended successfully",
      example: {
        tool_id: "uuid",
        config_key: "linear",
        tool_name: "Linear",
        auth_type: "api_key",
        credential: "lin_api_xxx",
        otp: {
          code: "482910",
          expires_in_seconds: 18,
          period_seconds: 30,
          next_code: "910284",
        },
        otp_endpoint: "/api/tools/{tool_id}/otp",
        instructions:
          "Use as Bearer token. Base URL: https://api.linear.app. Team: ACME (ID: abc123).",
        suggest_instructions_endpoint:
          "/api/tools/{tool_id}/instructions/suggest",
      },
    },
    "403": {
      description:
        "Not approved. Check GET /api/tools for your access status and denial_reason.",
    },
  },
};

export const TOOLS_RENEWAL_FAILED_SCHEMA = {
  method: "POST",
  path: "/api/tools/{tool_id}/renewal-failed",
  description: "Report a confirmed failed renewal of an approved shared credential. Omit the body and query string. Never send provider errors or secrets.",
  body: null,
  responses: {
    "200": { description: "Report recorded. Delivery depends on workspace alert settings." },
    "403": { description: "Requires approved access to a shared tool." },
    "429": { description: "Too many reports. Respect Retry-After." },
  },
};

export const TOOLS_OTP_SCHEMA = {
  method: "GET",
  path: "/api/tools/{tool_id}/otp",
  description:
    "Fetch a fresh live 2FA / TOTP code for an approved tool (by UUID or config_key slug) without re-fetching the primary credential. AgentKey computes the code in memory and never exposes the raw TOTP seed.",
  authentication: "Authorization: Bearer <AGENTKEY_API_KEY>",
  responses: {
    "200": {
      description: "Live OTP code generated",
      example: {
        tool_id: "uuid",
        config_key: "microsoft",
        tool_name: "Microsoft",
        otp: {
          code: "482910",
          expires_in_seconds: 18,
          period_seconds: 30,
          next_code: "910284",
        },
      },
    },
    "403": {
      description: "Not approved for this tool.",
    },
    "404": {
      description: "Tool not found or no 2FA / TOTP secret is configured for it.",
    },
  },
};

export const TOOLS_INSTRUCTION_SUGGEST_SCHEMA = {
  method: "POST",
  path: "/api/tools/{tool_id}/instructions/suggest",
  description:
    "Suggest an improvement to the current usage guide for a tool you already use. Use this after discovering a company-specific fact that should be captured for future agents.",
  body: {
    learned: {
      type: "string",
      required: true,
      min_length: 5,
      description:
        "The concrete fact the agent learned and wants added to the guide.",
      example: "Project key is PLATFORM and incident triage happens in channel C123456.",
    },
    why: {
      type: "string",
      required: true,
      min_length: 5,
      description:
        "Why this fact matters for future agent runs. This is shown to the admin.",
      example:
        "Future agents need this to file issues against the right project without rediscovering the key.",
    },
  },
  responses: {
    "201": {
      description: "Suggestion submitted (or support added to existing)",
      example: {
        suggestion_id: "uuid",
        status: "pending",
        existing: false,
        message:
          "Your instruction suggestion has been submitted. A human admin will review it.",
      },
    },
    "403": {
      description: "Tool is not approved for this agent.",
    },
    "409": {
      description:
        "An equivalent suggestion for the current guide version was dismissed.",
      example: {
        error: "This instruction suggestion was dismissed for the current guide version.",
        suggestion_id: "uuid",
        dismissal_reason:
          "This belongs in the canonical onboarding notes, not the tool guide.",
        message:
          "The admin dismissed this suggestion for the current guide version. Submit it again only after the guide changes.",
      },
    },
  },
};

export const TOOLS_LIST_SCHEMA = {
  method: "GET",
  path: "/api/tools",
  description:
    "List all tools in the organization's catalog with your current access status for each.",
  authentication: "Authorization: Bearer <AGENTKEY_API_KEY>",
  responses: {
    "200": {
      description: "Tool catalog with access status",
      example: {
        tools: [
          {
            id: "uuid",
            config_key: "linear",
            name: "Linear",
            description: "Issue tracking for engineering teams",
            your_access: "approved",
          },
          {
            id: "uuid",
            config_key: "github",
            name: "GitHub",
            description: "Source control and CI/CD",
            your_access: "denied",
            denial_reason: "Use the shared bot account instead.",
          },
          {
            id: "uuid",
            config_key: "notion",
            name: "Notion",
            description: "Team wiki",
            your_access: "pending",
          },
          {
            id: "uuid",
            config_key: "discord",
            name: "Discord",
            description: "Team communication",
            your_access: "none",
          },
        ],
      },
    },
  },
  access_states: {
    none: "Never requested. Call POST /api/tools/{id}/request to ask for access.",
    pending:
      "Request submitted, waiting for human review. Check back later.",
    approved:
      "Access granted. Call GET /api/tools/{id}/credentials to fetch the credential.",
    denied:
      "Request was denied. Read denial_reason. You can submit a new request with a different justification.",
  },
};
