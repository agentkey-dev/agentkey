CREATE TABLE `tool_passkeys` (
	`id` text PRIMARY KEY NOT NULL,
	`organization_id` text NOT NULL,
	`tool_id` text NOT NULL,
	`agent_id` text,
	`label` text DEFAULT 'AgentKey' NOT NULL,
	`rp_id` text NOT NULL,
	`credential_id` text NOT NULL,
	`user_handle` text DEFAULT '' NOT NULL,
	`user_name` text,
	`user_display_name` text,
	`algorithm` integer DEFAULT -7 NOT NULL,
	`public_key_fingerprint` text NOT NULL,
	`private_key_encrypted` text NOT NULL,
	`is_resident_credential` integer DEFAULT true NOT NULL,
	`backup_eligibility` integer DEFAULT true NOT NULL,
	`backup_state` integer DEFAULT true NOT NULL,
	`sign_count` integer DEFAULT 0 NOT NULL,
	`enrolled_by_actor_type` text DEFAULT 'agent' NOT NULL,
	`enrolled_by_actor_id` text NOT NULL,
	`enrolled_by_actor_label` text NOT NULL,
	`last_used_at` integer,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`organization_id`) REFERENCES `organizations`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`tool_id`) REFERENCES `tools`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`agent_id`) REFERENCES `agents`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `tool_passkeys_organization_id_idx` ON `tool_passkeys` (`organization_id`);--> statement-breakpoint
CREATE INDEX `tool_passkeys_tool_id_idx` ON `tool_passkeys` (`tool_id`);--> statement-breakpoint
CREATE INDEX `tool_passkeys_agent_id_idx` ON `tool_passkeys` (`agent_id`);--> statement-breakpoint
CREATE UNIQUE INDEX `tool_passkeys_tool_credential_idx` ON `tool_passkeys` (`organization_id`,`tool_id`,`credential_id`);