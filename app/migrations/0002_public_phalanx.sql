CREATE TABLE `agent_keys` (
	`id` text PRIMARY KEY NOT NULL,
	`organization_id` text NOT NULL,
	`agent_id` text NOT NULL,
	`label` text NOT NULL,
	`key_prefix` text NOT NULL,
	`key_hash` text NOT NULL,
	`status` text DEFAULT 'active' NOT NULL,
	`last_used_at` integer,
	`revoked_at` integer,
	`created_by_user_id` text NOT NULL,
	`created_by_email` text NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`organization_id`) REFERENCES `organizations`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`agent_id`) REFERENCES `agents`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `agent_keys_organization_id_idx` ON `agent_keys` (`organization_id`);--> statement-breakpoint
CREATE INDEX `agent_keys_agent_id_idx` ON `agent_keys` (`agent_id`);--> statement-breakpoint
CREATE UNIQUE INDEX `agent_keys_key_hash_idx` ON `agent_keys` (`key_hash`);--> statement-breakpoint
CREATE TABLE `steward_keys` (
	`id` text PRIMARY KEY NOT NULL,
	`organization_id` text NOT NULL,
	`name` text NOT NULL,
	`key_prefix` text NOT NULL,
	`key_hash` text NOT NULL,
	`scopes` text NOT NULL,
	`status` text DEFAULT 'active' NOT NULL,
	`last_used_at` integer,
	`revoked_at` integer,
	`created_by_user_id` text NOT NULL,
	`created_by_email` text NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`organization_id`) REFERENCES `organizations`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `steward_keys_organization_id_idx` ON `steward_keys` (`organization_id`);--> statement-breakpoint
CREATE UNIQUE INDEX `steward_keys_key_hash_idx` ON `steward_keys` (`key_hash`);--> statement-breakpoint
ALTER TABLE `organization_notification_settings` ADD `steward_managed` integer DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE `tools` ADD `rotation_policy` text DEFAULT 'periodic' NOT NULL;--> statement-breakpoint
ALTER TABLE `tools` ADD `auth_metadata` text;