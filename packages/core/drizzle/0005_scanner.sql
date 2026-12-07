PRAGMA foreign_keys=OFF;--> statement-breakpoint
CREATE TABLE `__new_findings` (
	`id` text PRIMARY KEY NOT NULL,
	`run_id` text NOT NULL,
	`result_id` text,
	`page_id` text,
	`source` text NOT NULL,
	`severity` text NOT NULL,
	`confidence` real NOT NULL,
	`category` text NOT NULL,
	`title` text NOT NULL,
	`observations_json` text NOT NULL,
	`hypothesis` text NOT NULL,
	`recommendation` text NOT NULL,
	`reproduction_steps_json` text NOT NULL,
	`patch_diff` text,
	`patch_status` text NOT NULL,
	`files_json` text NOT NULL,
	`critic_json` text NOT NULL,
	`group_key` text NOT NULL,
	`rule_id` text,
	`target` text,
	`verification` text,
	FOREIGN KEY (`run_id`) REFERENCES `runs`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`result_id`) REFERENCES `test_results`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`page_id`) REFERENCES `pages`(`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "findings_source_check" CHECK("__new_findings"."source" in ('runner', 'catalog', 'llm', 'visual', 'scanner', 'probe')),
	CONSTRAINT "findings_severity_check" CHECK("__new_findings"."severity" in ('critical', 'high', 'medium', 'low')),
	CONSTRAINT "findings_category_check" CHECK("__new_findings"."category" in ('functional', 'backend', 'frontend', 'auth', 'data', 'config', 'flaky', 'a11y', 'visual', 'security')),
	CONSTRAINT "findings_patch_status_check" CHECK("__new_findings"."patch_status" in ('applies', 'does_not_apply', 'rejected', 'none')),
	CONSTRAINT "findings_verification_check" CHECK("__new_findings"."verification" in ('deterministic', 'llm_confirmed', 'llm_rejected', 'unverified')),
	CONSTRAINT "findings_confidence_check" CHECK("__new_findings"."confidence" between 0 and 1),
	CONSTRAINT "findings_scanner_target_check" CHECK("__new_findings"."source" not in ('scanner', 'probe') or ("__new_findings"."rule_id" is not null and "__new_findings"."target" is not null)),
	CONSTRAINT "findings_security_key_check" CHECK("__new_findings"."category" <> 'security' or "__new_findings"."source" not in ('scanner', 'probe') or (length(trim("__new_findings"."rule_id")) > 0 and length(trim("__new_findings"."target")) > 0)),
	CONSTRAINT "findings_runner_owner_check" CHECK("__new_findings"."source" <> 'runner' or "__new_findings"."result_id" is not null),
	CONSTRAINT "findings_visual_owner_check" CHECK("__new_findings"."source" <> 'visual' or ("__new_findings"."page_id" is not null and "__new_findings"."result_id" is null))
);
--> statement-breakpoint
-- The old table has no `verification` column: existing findings are copied without it (NULL).
INSERT INTO `__new_findings`("id", "run_id", "result_id", "page_id", "source", "severity", "confidence", "category", "title", "observations_json", "hypothesis", "recommendation", "reproduction_steps_json", "patch_diff", "patch_status", "files_json", "critic_json", "group_key", "rule_id", "target") SELECT "id", "run_id", "result_id", "page_id", "source", "severity", "confidence", "category", "title", "observations_json", "hypothesis", "recommendation", "reproduction_steps_json", "patch_diff", "patch_status", "files_json", "critic_json", "group_key", "rule_id", "target" FROM `findings`;--> statement-breakpoint
DROP TABLE `findings`;--> statement-breakpoint
ALTER TABLE `__new_findings` RENAME TO `findings`;--> statement-breakpoint
PRAGMA foreign_keys=ON;--> statement-breakpoint
CREATE INDEX `findings_run_id_idx` ON `findings` (`run_id`);--> statement-breakpoint
CREATE INDEX `findings_group_key_idx` ON `findings` (`group_key`);--> statement-breakpoint
CREATE INDEX `findings_rule_target_idx` ON `findings` (`rule_id`,`target`);--> statement-breakpoint
ALTER TABLE `runs` ADD `scanner_json` text;