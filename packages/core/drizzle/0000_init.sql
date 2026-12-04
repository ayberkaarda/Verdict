CREATE TABLE `ai_runs` (
	`id` text PRIMARY KEY NOT NULL,
	`run_id` text,
	`purpose` text NOT NULL,
	`profile_id` text NOT NULL,
	`provider_origin` text NOT NULL,
	`model` text NOT NULL,
	`prompt_hash` text NOT NULL,
	`input_tokens` integer,
	`output_tokens` integer,
	`usage_reported` integer NOT NULL,
	`latency_ms` integer NOT NULL,
	`tokens_per_sec` real,
	`parse_ok` integer NOT NULL,
	`retry_of` text,
	FOREIGN KEY (`run_id`) REFERENCES `runs`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`retry_of`) REFERENCES `ai_runs`(`id`) ON UPDATE no action ON DELETE set null,
	CONSTRAINT "ai_runs_purpose_check" CHECK("ai_runs"."purpose" in ('calibrate', 'plan', 'generate', 'analyze_failure', 'verify_finding'))
);
--> statement-breakpoint
CREATE INDEX `ai_runs_run_id_idx` ON `ai_runs` (`run_id`);--> statement-breakpoint
CREATE TABLE `calibration` (
	`id` text PRIMARY KEY NOT NULL,
	`profile_id` text NOT NULL,
	`model` text NOT NULL,
	`machine_id` text NOT NULL,
	`tokens_per_sec` real NOT NULL,
	`estimated` integer NOT NULL,
	`measured_at` integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX `calibration_lookup_idx` ON `calibration` (`profile_id`,`model`,`machine_id`,`measured_at`);--> statement-breakpoint
CREATE TABLE `evidence` (
	`id` text PRIMARY KEY NOT NULL,
	`run_id` text NOT NULL,
	`owner_kind` text NOT NULL,
	`owner_id` text NOT NULL,
	`kind` text NOT NULL,
	`path_or_json` text NOT NULL,
	FOREIGN KEY (`run_id`) REFERENCES `runs`(`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "evidence_owner_kind_check" CHECK("evidence"."owner_kind" in ('result', 'page', 'finding')),
	CONSTRAINT "evidence_kind_check" CHECK("evidence"."kind" in ('screenshot', 'aria_snapshot', 'console', 'page_error', 'http_response', 'transport_failure', 'stderr', 'stack', 'visual_diff'))
);
--> statement-breakpoint
CREATE INDEX `evidence_run_id_idx` ON `evidence` (`run_id`);--> statement-breakpoint
CREATE INDEX `evidence_owner_idx` ON `evidence` (`owner_kind`,`owner_id`);--> statement-breakpoint
CREATE TABLE `findings` (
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
	FOREIGN KEY (`run_id`) REFERENCES `runs`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`result_id`) REFERENCES `test_results`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`page_id`) REFERENCES `pages`(`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "findings_source_check" CHECK("findings"."source" in ('runner', 'catalog', 'llm', 'visual', 'scanner', 'probe')),
	CONSTRAINT "findings_severity_check" CHECK("findings"."severity" in ('critical', 'high', 'medium', 'low')),
	CONSTRAINT "findings_category_check" CHECK("findings"."category" in ('functional', 'backend', 'frontend', 'auth', 'data', 'config', 'flaky', 'a11y', 'visual')),
	CONSTRAINT "findings_patch_status_check" CHECK("findings"."patch_status" in ('applies', 'does_not_apply', 'rejected', 'none')),
	CONSTRAINT "findings_confidence_check" CHECK("findings"."confidence" between 0 and 1),
	CONSTRAINT "findings_scanner_target_check" CHECK("findings"."source" not in ('scanner', 'probe') or ("findings"."rule_id" is not null and "findings"."target" is not null))
);
--> statement-breakpoint
CREATE INDEX `findings_run_id_idx` ON `findings` (`run_id`);--> statement-breakpoint
CREATE INDEX `findings_group_key_idx` ON `findings` (`group_key`);--> statement-breakpoint
CREATE INDEX `findings_rule_target_idx` ON `findings` (`rule_id`,`target`);--> statement-breakpoint
CREATE TABLE `locator_fingerprints` (
	`id` text PRIMARY KEY NOT NULL,
	`spec_revision_id` text NOT NULL,
	`result_id` text NOT NULL,
	`step_index` integer NOT NULL,
	`fingerprint_json` text NOT NULL,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`spec_revision_id`) REFERENCES `spec_revisions`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`result_id`) REFERENCES `test_results`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `locator_fingerprints_revision_step_idx` ON `locator_fingerprints` (`spec_revision_id`,`step_index`,`created_at`);--> statement-breakpoint
CREATE TABLE `pages` (
	`id` text PRIMARY KEY NOT NULL,
	`run_id` text NOT NULL,
	`url` text NOT NULL,
	`document_status` integer,
	`page_errors` integer NOT NULL,
	`console_errors` integer NOT NULL,
	`http_error_responses` integer NOT NULL,
	`transport_failures` integer NOT NULL,
	`axe_status` text NOT NULL,
	`axe_violations` text NOT NULL,
	`lcp_ms` real,
	`cls` real,
	`ttfb_ms` real,
	`screenshot_path` text,
	FOREIGN KEY (`run_id`) REFERENCES `runs`(`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "pages_axe_status_check" CHECK("pages"."axe_status" in ('ok', 'failed', 'skipped'))
);
--> statement-breakpoint
CREATE INDEX `pages_run_id_idx` ON `pages` (`run_id`);--> statement-breakpoint
CREATE TABLE `projects` (
	`id` text PRIMARY KEY NOT NULL,
	`path` text NOT NULL,
	`name` text NOT NULL,
	`fingerprint` text NOT NULL,
	`analysis_json` text,
	`launch_plan_json` text,
	`created_at` integer NOT NULL,
	`last_run_at` integer
);
--> statement-breakpoint
CREATE UNIQUE INDEX `projects_path_unique` ON `projects` (`path`);--> statement-breakpoint
CREATE TABLE `run_events` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`run_id` text NOT NULL,
	`ts` integer NOT NULL,
	`type` text NOT NULL,
	`payload_json` text NOT NULL,
	FOREIGN KEY (`run_id`) REFERENCES `runs`(`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "run_events_type_check" CHECK("run_events"."type" in ('phase', 'log', 'service_status', 'page_discovered', 'test_started', 'test_finished', 'finding', 'score_updated', 'llm_token', 'run_finished'))
);
--> statement-breakpoint
CREATE INDEX `run_events_run_id_idx` ON `run_events` (`run_id`,`id`);--> statement-breakpoint
CREATE TABLE `runs` (
	`id` text PRIMARY KEY NOT NULL,
	`project_id` text,
	`target_json` text NOT NULL,
	`origins_json` text NOT NULL,
	`mode` text NOT NULL,
	`status` text NOT NULL,
	`phase` text NOT NULL,
	`started_at` integer NOT NULL,
	`finished_at` integer,
	`partial` integer NOT NULL,
	`score_json` text,
	`metrics_json` text,
	FOREIGN KEY (`project_id`) REFERENCES `projects`(`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "runs_mode_check" CHECK("runs"."mode" in ('quick', 'standard', 'deep')),
	CONSTRAINT "runs_status_check" CHECK("runs"."status" in ('pending', 'running', 'completed', 'cancelled', 'failed')),
	CONSTRAINT "runs_phase_check" CHECK("runs"."phase" in ('idle', 'discovering', 'starting_app', 'crawling', 'planning', 'generating', 'running', 'analyzing', 'adapting', 'scanning', 'reporting', 'done', 'cancelled', 'failed'))
);
--> statement-breakpoint
CREATE INDEX `runs_project_started_idx` ON `runs` (`project_id`,`started_at`);--> statement-breakpoint
CREATE TABLE `settings` (
	`key` text PRIMARY KEY NOT NULL,
	`value_json` text NOT NULL
);
--> statement-breakpoint
CREATE TABLE `spec_revisions` (
	`id` text PRIMARY KEY NOT NULL,
	`spec_id` text NOT NULL,
	`revision` integer NOT NULL,
	`spec_json` text NOT NULL,
	`reason` text NOT NULL,
	`created_run_id` text,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`spec_id`) REFERENCES `test_specs`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`created_run_id`) REFERENCES `runs`(`id`) ON UPDATE no action ON DELETE set null,
	CONSTRAINT "spec_revisions_reason_check" CHECK("spec_revisions"."reason" in ('created', 'heal_approved', 'edited'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX `spec_revisions_spec_revision_unique` ON `spec_revisions` (`spec_id`,`revision`);--> statement-breakpoint
CREATE TABLE `test_results` (
	`id` text PRIMARY KEY NOT NULL,
	`run_id` text NOT NULL,
	`spec_revision_id` text NOT NULL,
	`status` text NOT NULL,
	`attempts` integer NOT NULL,
	`duration_ms` integer,
	`failed_step_index` integer,
	`error_message` text,
	`action_history_json` text NOT NULL,
	`healed` integer NOT NULL,
	`heal_json` text,
	FOREIGN KEY (`run_id`) REFERENCES `runs`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`spec_revision_id`) REFERENCES `spec_revisions`(`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "test_results_status_check" CHECK("test_results"."status" in ('passed', 'failed', 'flaky', 'skipped', 'timeout'))
);
--> statement-breakpoint
CREATE INDEX `test_results_run_id_idx` ON `test_results` (`run_id`);--> statement-breakpoint
CREATE INDEX `test_results_spec_revision_id_idx` ON `test_results` (`spec_revision_id`);--> statement-breakpoint
CREATE TABLE `test_specs` (
	`id` text PRIMARY KEY NOT NULL,
	`project_id` text NOT NULL,
	`slug` text NOT NULL,
	`origin` text NOT NULL,
	`status` text NOT NULL,
	`current_revision_id` text,
	`created_run_id` text,
	`healed_count` integer NOT NULL,
	`pending_heal_json` text,
	FOREIGN KEY (`project_id`) REFERENCES `projects`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`current_revision_id`) REFERENCES `spec_revisions`(`id`) ON UPDATE no action ON DELETE set null,
	FOREIGN KEY (`created_run_id`) REFERENCES `runs`(`id`) ON UPDATE no action ON DELETE set null,
	CONSTRAINT "test_specs_origin_check" CHECK("test_specs"."origin" in ('smoke', 'openapi', 'llm', 'adaptive')),
	CONSTRAINT "test_specs_status_check" CHECK("test_specs"."status" in ('active', 'kept', 'retired'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX `test_specs_project_slug_unique` ON `test_specs` (`project_id`,`slug`);--> statement-breakpoint
CREATE TABLE `visual_baselines` (
	`id` text PRIMARY KEY NOT NULL,
	`project_id` text NOT NULL,
	`page_path` text NOT NULL,
	`viewport` text NOT NULL,
	`image_path` text NOT NULL,
	`approved_run_id` text,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`project_id`) REFERENCES `projects`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`approved_run_id`) REFERENCES `runs`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE INDEX `visual_baselines_project_page_idx` ON `visual_baselines` (`project_id`,`page_path`);--> statement-breakpoint
CREATE TABLE `workspace_trust` (
	`id` text PRIMARY KEY NOT NULL,
	`canonical_path` text NOT NULL,
	`scripts_hash` text NOT NULL,
	`lockfile_hash` text,
	`trusted_at` integer NOT NULL,
	`revoked_at` integer
);
--> statement-breakpoint
CREATE INDEX `workspace_trust_path_idx` ON `workspace_trust` (`canonical_path`);