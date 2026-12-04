CREATE TABLE `spec_status_changes` (
	`id` text PRIMARY KEY NOT NULL,
	`spec_id` text NOT NULL,
	`from_status` text NOT NULL,
	`to_status` text NOT NULL,
	`reason` text NOT NULL,
	`run_id` text,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`spec_id`) REFERENCES `test_specs`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`run_id`) REFERENCES `runs`(`id`) ON UPDATE no action ON DELETE set null,
	CONSTRAINT "spec_status_changes_from_check" CHECK("spec_status_changes"."from_status" in ('active', 'kept', 'retired')),
	CONSTRAINT "spec_status_changes_to_check" CHECK("spec_status_changes"."to_status" in ('active', 'kept', 'retired')),
	CONSTRAINT "spec_status_changes_reason_check" CHECK("spec_status_changes"."reason" in ('passed_runs', 'route_gone', 'consecutive_failures', 'manual'))
);
--> statement-breakpoint
CREATE INDEX `spec_status_changes_spec_idx` ON `spec_status_changes` (`spec_id`,`created_at`);--> statement-breakpoint
CREATE INDEX `test_specs_project_status_idx` ON `test_specs` (`project_id`,`status`);--> statement-breakpoint
-- Spec revisions are immutable (SPEC §6). `created_run_id` stays writable so that deleting a run
-- can set it to NULL through its foreign key.
CREATE TRIGGER `spec_revisions_immutable` BEFORE UPDATE OF `spec_id`, `revision`, `spec_json`, `reason`, `created_at` ON `spec_revisions`
BEGIN
	SELECT RAISE(ABORT, 'spec_revisions rows are immutable');
END;
