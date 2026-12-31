import { z } from "zod";
import {
  stewardScopeValues,
  toolAuthTypeEnum,
  toolRotationPolicyEnum,
} from "@/lib/db/schema";
import { AppError } from "@/lib/http";
import { normalizeToolUrl } from "@/lib/tool-branding";
import { parseTotpSecretInput } from "@/lib/totp";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const TOOL_CONFIG_KEY_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

export function isUuid(value: string) {
  return UUID_RE.test(value);
}

function validateOptionalTotpSecret(
  totpSecret: string | undefined,
  ctx: z.RefinementCtx,
  path: Array<string | number> = ["totpSecret"],
) {
  if (!totpSecret) {
    return;
  }

  try {
    parseTotpSecretInput(totpSecret);
  } catch (error) {
    ctx.addIssue({
      code: "custom",
      message:
        error instanceof AppError
          ? error.message
          : "Invalid TOTP secret.",
      path,
    });
  }
}

export function assertValidUuid(value: string, label = "ID") {
  if (!UUID_RE.test(value)) {
    throw new AppError(
      `${label} is not a valid identifier.`,
      404,
      `Check the ${label.toLowerCase()} value. Use GET /api/tools to find valid tool IDs.`,
    );
  }
}

export function assertValidToolIdentifier(value: string, label = "Tool ID") {
  if (
    !UUID_RE.test(value) &&
    (value.length < 1 || value.length > 120 || !TOOL_CONFIG_KEY_RE.test(value))
  ) {
    throw new AppError(
      `${label} is not a valid identifier.`,
      404,
      `Check the ${label.toLowerCase()} value (UUID or config_key slug). Use GET /api/tools to find valid tool IDs and config_key slugs.`,
    );
  }
}

export const createAgentSchema = z.object({
  name: z.string().trim().min(2).max(120),
  description: z.string().trim().max(500).default(""),
});

export const updateAgentSchema = z.object({
  name: z.string().trim().min(2).max(120).optional(),
  description: z.string().trim().max(500).optional(),
});

export const TOOL_INSTRUCTIONS_MAX_LENGTH = 16000;

export const toolAuthMetadataSchema = z
  .object({
    headerFormat: z.string().trim().max(120).nullable().optional(),
    secondFactor: z
      .enum(["none", "totp", "passkey", "email_otp", "hardware_mfa"])
      .nullable()
      .optional(),
    inboxAlias: z.string().trim().max(160).nullable().optional(),
    allowAgentPasskeyEnroll: z.boolean().nullable().optional(),
  })
  .strict();

export const createToolSchema = z
  .object({
    name: z.string().trim().min(2).max(120),
    description: z.string().trim().max(500).default(""),
    url: z
      .string()
      .trim()
      .max(500)
      .optional()
      .refine(
        (value) => value === undefined || value === "" || !!normalizeToolUrl(value),
        "Enter a valid HTTP or HTTPS URL.",
      ),
    authType: z.enum(toolAuthTypeEnum.enumValues),
    rotationPolicy: z.enum(toolRotationPolicyEnum.enumValues).optional(),
    authMetadata: toolAuthMetadataSchema.nullable().optional(),
    credentialMode: z.enum(["shared", "per_agent"]),
    credential: z.string().trim().optional(),
    credentialExpiresAt: z.string().datetime().nullable().optional(),
    totpSecret: z.string().trim().max(500).optional(),
    instructions: z.string().trim().max(TOOL_INSTRUCTIONS_MAX_LENGTH).optional(),
    sourceSuggestionId: z.string().uuid().optional(),
    grantAgentIds: z.array(z.string().uuid()).max(100).optional(),
  })
  .superRefine((value, ctx) => {
    if (
      value.credentialMode === "shared" &&
      value.authType !== "passkey" &&
      !value.credential
    ) {
      ctx.addIssue({
        code: "custom",
        message: "Shared tools require a credential.",
        path: ["credential"],
      });
    }

    if (value.credentialMode === "per_agent" && value.credential) {
      ctx.addIssue({
        code: "custom",
        message: "Per-agent tools cannot store a shared credential.",
        path: ["credential"],
      });
    }

    if (value.credentialMode === "per_agent" && value.credentialExpiresAt) {
      ctx.addIssue({
        code: "custom",
        message: "Only shared credentials support an expiration date.",
        path: ["credentialExpiresAt"],
      });
    }

    if (value.credentialMode === "per_agent" && value.totpSecret) {
      ctx.addIssue({
        code: "custom",
        message: "Per-agent tools cannot store a shared TOTP secret.",
        path: ["totpSecret"],
      });
    }

    if (
      value.credentialMode === "per_agent" &&
      value.grantAgentIds &&
      value.grantAgentIds.length > 0
    ) {
      ctx.addIssue({
        code: "custom",
        message:
          "Only shared tools can grant access immediately during creation.",
        path: ["grantAgentIds"],
      });
    }

    validateOptionalTotpSecret(value.totpSecret, ctx);
  });

export const updateToolSchema = z
  .object({
    name: z.string().trim().min(2).max(120).optional(),
    description: z.string().trim().max(500).optional(),
    url: z
      .string()
      .trim()
      .max(500)
      .optional()
      .refine(
        (value) => value === undefined || value === "" || !!normalizeToolUrl(value),
        "Enter a valid HTTP or HTTPS URL.",
      ),
    authType: z.enum(toolAuthTypeEnum.enumValues).optional(),
    rotationPolicy: z.enum(toolRotationPolicyEnum.enumValues).optional(),
    authMetadata: toolAuthMetadataSchema.nullable().optional(),
    credential: z.string().trim().optional(),
    totpSecret: z.string().trim().max(500).optional(),
    clearTotpSecret: z.boolean().optional(),
    instructions: z.string().trim().max(TOOL_INSTRUCTIONS_MAX_LENGTH).optional(),
    credentialExpiresAt: z.string().datetime().nullable().optional(),
    acceptedInstructionSuggestionId: z.string().uuid().optional(),
    acceptedInstructionSuggestionIds: z.array(z.string().uuid()).max(50).optional(),
    restoreInstructionVersionId: z.string().uuid().optional(),
  })
  .superRefine((value, ctx) => {
    validateOptionalTotpSecret(value.totpSecret, ctx);
  });

export const requestAccessSchema = z.object({
  reason: z.string().trim().min(5).max(500),
});

export const suggestToolSchema = z.object({
  name: z.string().trim().min(2).max(120),
  url: z
    .string()
    .trim()
    .max(500)
    .optional()
    .refine(
      (value) => value === undefined || value === "" || !!normalizeToolUrl(value),
      "Enter a valid HTTP or HTTPS URL.",
    ),
  reason: z.string().trim().min(5).max(500),
});

export const suggestToolInstructionSchema = z.object({
  // Bounded like every other agent-supplied free-text field. `learned` is
  // merged into the tool's usage guide, which is capped at 4000 chars and is
  // vended to every approved agent alongside the credential; an unbounded
  // field here let one agent push arbitrarily large text into that path.
  //
  // Deliberately more generous than the 500-char cap on `reason` elsewhere —
  // these carry technical notes and are expected to run long (see the
  // "accepts notes longer than 500 characters" test). The point is a ceiling,
  // not a tight limit.
  learned: z.string().trim().min(5).max(2000),
  why: z.string().trim().min(5).max(2000),
});

export const approveRequestSchema = z
  .object({
    credential: z.string().trim().optional(),
    totpSecret: z.string().trim().max(500).optional(),
  })
  .superRefine((value, ctx) => {
    validateOptionalTotpSecret(value.totpSecret, ctx);
  });

export const assignToolToAgentSchema = z
  .object({
    toolId: z.string().uuid(),
    credential: z.string().trim().optional(),
    totpSecret: z.string().trim().max(500).optional(),
  })
  .superRefine((value, ctx) => {
    validateOptionalTotpSecret(value.totpSecret, ctx);
  });

export const denyRequestSchema = z.object({
  reason: z.string().trim().max(500).optional(),
});

export const dismissInstructionSuggestionSchema = z.object({
  reason: z.string().trim().min(5),
});

export const notificationSettingsSchema = z.object({
  expiryEmail: z.boolean().optional(),
  expirySlack: z.boolean().optional(),
  expiryDiscord: z.boolean().optional(),
  slackWebhook: z.string().trim().optional(),
  discordWebhook: z.string().trim().optional(),
  clearSlack: z.boolean().optional(),
  clearDiscord: z.boolean().optional(),
  stewardManaged: z.boolean().optional(),
});

export const createStewardKeySchema = z.object({
  name: z.string().trim().min(2).max(120),
  scopes: z
    .array(z.enum(stewardScopeValues))
    .min(1)
    .max(12)
    .default(["*"]),
});

export const createAgentSubKeySchema = z.object({
  label: z
    .string()
    .trim()
    .min(2)
    .max(64)
    .regex(
      /^[a-zA-Z0-9][a-zA-Z0-9._:-]*$/,
      "Sub-key labels may only contain letters, digits, dots, colons, underscores, and hyphens.",
    ),
});

export const batchInboxOperationSchema = z.discriminatedUnion("action", [
  z
    .object({
      action: z.literal("approve_request"),
      requestId: z.string().uuid(),
      credential: z.string().trim().optional(),
      totpSecret: z.string().trim().max(500).optional(),
    })
    .superRefine((val, ctx) => validateOptionalTotpSecret(val.totpSecret, ctx)),
  z.object({
    action: z.literal("deny_request"),
    requestId: z.string().uuid(),
    reason: z.string().trim().max(500).optional(),
  }),
  z.object({
    action: z.literal("dismiss_tool_suggestion"),
    suggestionId: z.string().uuid(),
  }),
  z.object({
    action: z.literal("dismiss_instruction_suggestion"),
    suggestionId: z.string().uuid(),
    reason: z.string().trim().min(5).max(500),
  }),
  z
    .object({
      action: z.literal("assign_tool"),
      agentId: z.string().uuid(),
      toolId: z.string().uuid(),
      credential: z.string().trim().optional(),
      totpSecret: z.string().trim().max(500).optional(),
    })
    .superRefine((val, ctx) => validateOptionalTotpSecret(val.totpSecret, ctx)),
]);

export const batchInboxSchema = z.object({
  operations: z.array(batchInboxOperationSchema).min(1).max(100),
});

export const stewardRadarQuerySchema = z.object({
  hours: z.coerce.number().int().min(1).max(720).default(24),
  defaultAgentId: z.string().uuid().optional(),
});

export const auditFiltersSchema = z.object({
  action: z.string().trim().optional(),
  agent_id: z.string().uuid().optional(),
  tool_id: z.string().uuid().optional(),
  from: z.string().datetime().optional(),
  to: z.string().datetime().optional(),
});

const cdpPasskeyCredentialInputSchema = z.object({
  credentialId: z.string().trim().min(1).max(2048),
  rpId: z.string().trim().min(1).max(253),
  privateKey: z.string().trim().min(1).max(8192),
  userHandle: z.string().trim().max(256).optional(),
  userName: z.string().trim().max(160).nullable().optional(),
  userDisplayName: z.string().trim().max(160).nullable().optional(),
  signCount: z.number().int().min(0).max(0x7fffffff).optional(),
  isResidentCredential: z.boolean().optional(),
  isResidentKey: z.boolean().optional(),
  backupEligibility: z.boolean().optional(),
  backupState: z.boolean().optional(),
});

export const enrollPasskeySchema = z
  .object({
    label: z.string().trim().min(1).max(120).optional(),
    generate: z.boolean().optional(),
    agentId: z.string().uuid().nullable().optional(),
    rpId: z.string().trim().min(1).max(253).optional(),
    credentialId: z.string().trim().max(2048).optional(),
    privateKey: z.string().trim().max(8192).optional(),
    userHandle: z.string().trim().max(256).optional(),
    userName: z.string().trim().max(160).nullable().optional(),
    userDisplayName: z.string().trim().max(160).nullable().optional(),
    signCount: z.number().int().min(0).max(0x7fffffff).optional(),
    isResidentCredential: z.boolean().optional(),
    isResidentKey: z.boolean().optional(),
    backupEligibility: z.boolean().optional(),
    backupState: z.boolean().optional(),
    cdpCredential: cdpPasskeyCredentialInputSchema.optional(),
  })
  .superRefine((value, ctx) => {
    const src = value.cdpCredential ?? value;
    if (!src.rpId?.trim()) {
      ctx.addIssue({
        code: "custom",
        message: "rpId is required.",
        path: ["rpId"],
      });
    }
    if (!value.generate && !src.privateKey?.trim()) {
      ctx.addIssue({
        code: "custom",
        message:
          "privateKey (or cdpCredential.privateKey) is required unless generate is true.",
        path: ["privateKey"],
      });
    }
    if (!value.generate && !src.credentialId?.trim()) {
      ctx.addIssue({
        code: "custom",
        message:
          "credentialId (or cdpCredential.credentialId) is required unless generate is true.",
        path: ["credentialId"],
      });
    }
  });

export const syncPasskeyCounterSchema = z
  .object({
    passkeyId: z.string().uuid().optional(),
    credentialId: z.string().trim().min(1).max(2048).optional(),
    signCount: z.number().int().min(0).max(0x7fffffff),
  })
  .superRefine((value, ctx) => {
    if (!value.passkeyId && !value.credentialId) {
      ctx.addIssue({
        code: "custom",
        message: "Either passkeyId or credentialId is required.",
        path: ["credentialId"],
      });
    }
  });

export const assertPasskeySchema = z.object({
  passkeyId: z.string().uuid().optional(),
  credentialId: z.string().trim().min(1).max(2048).optional(),
  rpId: z.string().trim().min(1).max(253).optional(),
  origin: z.string().trim().min(1).max(500),
  challenge: z.string().trim().min(1).max(512),
  userVerification: z.enum(["required", "preferred", "discouraged"]).optional(),
});

export const adminLoginCredentialAccessSchema = z
  .object({
    field: z.enum(["username", "password", "otp"]),
    mode: z.enum(["copy", "reveal"]).default("copy"),
    agentId: z.string().uuid().optional(),
  })
  .strict();
