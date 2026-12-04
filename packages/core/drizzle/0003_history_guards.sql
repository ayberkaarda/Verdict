-- History guards (SPEC §6): spec revisions and locator fingerprints are what results executed and
-- matched, so SQL refuses to rewrite, replace or delete them while they are still needed.
--
-- Spec revisions: no column may change, except `created_run_id` becoming NULL once its run is
-- deleted (the foreign key's SET NULL). A revision is deleted only with its spec, and only when no
-- result of a retained run (one whose project still exists) executed it, so deleting a run or a
-- whole project still works. Foreign key actions run after the parent row is gone, which is what
-- the existence checks rely on.
DROP TRIGGER IF EXISTS `spec_revisions_immutable`;--> statement-breakpoint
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
-- REPLACE deletes the conflicting row without firing delete triggers: refuse it up front.
CREATE TRIGGER `spec_revisions_no_replace` BEFORE INSERT ON `spec_revisions`
WHEN EXISTS (
	SELECT 1 FROM `spec_revisions`
	WHERE `spec_revisions`.`id` = NEW.`id`
		OR (`spec_revisions`.`spec_id` = NEW.`spec_id` AND `spec_revisions`.`revision` = NEW.`revision`)
)
BEGIN
	SELECT RAISE(ABORT, 'spec_revisions rows cannot be replaced');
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
-- Locator fingerprints live exactly as long as their result: never updated or replaced, and
-- deleted only together with the result (a run or project deletion).
CREATE TRIGGER `locator_fingerprints_immutable` BEFORE UPDATE ON `locator_fingerprints`
BEGIN
	SELECT RAISE(ABORT, 'locator_fingerprints rows are immutable');
END;--> statement-breakpoint
CREATE TRIGGER `locator_fingerprints_no_replace` BEFORE INSERT ON `locator_fingerprints`
WHEN EXISTS (SELECT 1 FROM `locator_fingerprints` WHERE `locator_fingerprints`.`id` = NEW.`id`)
BEGIN
	SELECT RAISE(ABORT, 'locator_fingerprints rows cannot be replaced');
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
