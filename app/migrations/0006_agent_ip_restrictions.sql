CREATE TABLE `ip_alert_deliveries` (
	`agent_id` text NOT NULL,
	`membership_id` text NOT NULL,
	`attempt_id` text NOT NULL,
	`retry_at` integer NOT NULL,
	PRIMARY KEY(`agent_id`, `membership_id`),
	FOREIGN KEY (`agent_id`) REFERENCES `agents`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`membership_id`) REFERENCES `organization_memberships`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `ip_alert_attempt_idx` ON `ip_alert_deliveries` (`attempt_id`);--> statement-breakpoint
ALTER TABLE `agents` ADD `ip_restriction` text;