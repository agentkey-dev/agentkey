CREATE TABLE `credential_alert_deliveries` (
	`tool_id` text NOT NULL,
	`stage` text NOT NULL,
	`channel` text NOT NULL,
	`recipient_id` text NOT NULL,
	`event_at` integer NOT NULL,
	`attempt_id` text NOT NULL,
	`retry_at` integer,
	PRIMARY KEY(`tool_id`, `stage`, `channel`, `recipient_id`),
	FOREIGN KEY (`tool_id`) REFERENCES `tools`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `credential_alert_attempt_idx` ON `credential_alert_deliveries` (`attempt_id`);--> statement-breakpoint
ALTER TABLE `organization_notification_settings` ADD `expiry_email` integer DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE `organization_notification_settings` ADD `expiry_slack` integer DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE `organization_notification_settings` ADD `expiry_discord` integer DEFAULT false NOT NULL;--> statement-breakpoint
CREATE INDEX `tools_credential_expiry_idx` ON `tools` (`credential_expires_at`);