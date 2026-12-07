-- Rebuilds `runs` so its phase CHECK accepts `probing`. Dropping the old table would leave the
-- history-guard triggers (0003) that read `runs` pointing at a missing table, and SQLite refuses
-- the rename while they do; they are dropped first and recreated unchanged afterwards.
DROP TRIGGER IF EXISTS `spec_revisions_immutable`;--> statement-breakpoint
DROP TRIGGER IF EXISTS `spec_revisions_retained`;--> statement-breakpoint
DROP TRIGGER IF EXISTS `locator_fingerprints_retained`;--> statement-breakpoint
PRAGMA foreign_keys=OFF;--> statement-breakpoint
CREATE TABLE `__new_runs` (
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
	`scanner_json` text,
	FOREIGN KEY (`project_id`) REFERENCES `projects`(`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "runs_mode_check" CHECK("__new_runs"."mode" in ('quick', 'standard', 'deep')),
	CONSTRAINT "runs_status_check" CHECK("__new_runs"."status" in ('pending', 'running', 'completed', 'cancelled', 'failed')),
	CONSTRAINT "runs_phase_check" CHECK("__new_runs"."phase" in ('idle', 'discovering', 'starting_app', 'crawling', 'planning', 'generating', 'running', 'analyzing', 'adapting', 'scanning', 'probing', 'reporting', 'done', 'cancelled', 'failed'))
);
--> statement-breakpoint
INSERT INTO `__new_runs`("id", "project_id", "target_json", "origins_json", "mode", "status", "phase", "started_at", "finished_at", "partial", "score_json", "metrics_json", "scanner_json") SELECT "id", "project_id", "target_json", "origins_json", "mode", "status", "phase", "started_at", "finished_at", "partial", "score_json", "metrics_json", "scanner_json" FROM `runs`;--> statement-breakpoint
DROP TABLE `runs`;--> statement-breakpoint
ALTER TABLE `__new_runs` RENAME TO `runs`;--> statement-breakpoint
PRAGMA foreign_keys=ON;--> statement-breakpoint
CREATE INDEX `runs_project_started_idx` ON `runs` (`project_id`,`started_at`);--> statement-breakpoint
CREATE TRIGGER `spec_revisions_immutable` BEFORE UPDATE ON `spec_revisions`
WHEN NEW.`id` IS NOT OLD.`id`
	OR NEW.`spec_id` IS NOT OLD.`spec_id`
	OR NEW.`revision` IS NOT OLD.`revision`
	OR NEW.`spec_json` IS NOT OLD.`spec_json`
	OR NEW.`reason` IS NOT OLD.`reason`
	OR NEW.`created_at` IS NOT OLD.`created_at`
	OR (NEW.`created_run_id` IS NOT OLD.`created_run_id`
		AND (NEW.`created_run_id` IS NOT NULL
			OR EXISTS (SELECT 1 FROM `runs` WHERE `runs`.`id` = OLD.`created_run_id`)))
BEGIN
	SELECT RAISE(ABORT, 'spec_revisions rows are immutable');
END;--> statement-breakpoint
CREATE TRIGGER `spec_revisions_retained` BEFORE DELETE ON `spec_revisions`
WHEN EXISTS (SELECT 1 FROM `test_specs` WHERE `test_specs`.`id` = OLD.`spec_id`)
	OR EXISTS (
		SELECT 1 FROM `test_results`
		INNER JOIN `runs` ON `runs`.`id` = `test_results`.`run_id`
		INNER JOIN `projects` ON `projects`.`id` = `runs`.`project_id`
		WHERE `test_results`.`spec_revision_id` = OLD.`id`
	)
BEGIN
	SELECT RAISE(ABORT, 'spec_revisions rows are kept while their spec or a result needs them');
END;--> statement-breakpoint
CREATE TRIGGER `locator_fingerprints_retained` BEFORE DELETE ON `locator_fingerprints`
WHEN EXISTS (
	SELECT 1 FROM `test_results`
	INNER JOIN `runs` ON `runs`.`id` = `test_results`.`run_id`
	INNER JOIN `projects` ON `projects`.`id` = `runs`.`project_id`
	WHERE `test_results`.`id` = OLD.`result_id`
)
BEGIN
	SELECT RAISE(ABORT, 'locator_fingerprints rows are kept while their result is');
END;