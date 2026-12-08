CREATE TABLE `consent_history` (
	`id` text PRIMARY KEY NOT NULL,
	`at` integer NOT NULL,
	`kind` text NOT NULL,
	`decision` text NOT NULL,
	`path` text,
	`origin` text,
	`action` text,
	`run_id` text,
	CONSTRAINT "consent_history_kind_check" CHECK("consent_history"."kind" in ('workspace_trust', 'cloud_consent', 'audit_consent', 'mcp_approval', 'probe_authorisation')),
	CONSTRAINT "consent_history_decision_check" CHECK("consent_history"."decision" in ('granted', 'revoked', 'declined')),
	CONSTRAINT "consent_history_action_check" CHECK("consent_history"."action" in ('managed_launch', 'deep_run', 'risky_script', 'reuse_listener'))
);
--> statement-breakpoint
CREATE INDEX `consent_history_at_id_idx` ON `consent_history` (`at`,`id`);--> statement-breakpoint
CREATE INDEX `consent_history_kind_at_id_idx` ON `consent_history` (`kind`,`at`,`id`);--> statement-breakpoint
CREATE TRIGGER `consent_history_no_update` BEFORE UPDATE ON `consent_history`
BEGIN
	SELECT RAISE(ABORT, 'consent_history is append-only');
END;--> statement-breakpoint
CREATE TRIGGER `consent_history_no_delete` BEFORE DELETE ON `consent_history`
BEGIN
	SELECT RAISE(ABORT, 'consent_history is append-only');
END;--> statement-breakpoint
-- REPLACE can bypass DELETE triggers when recursive triggers are off; it can conflict on the
-- primary key or on an explicitly given rowid.
CREATE TRIGGER `consent_history_no_replace` BEFORE INSERT ON `consent_history`
WHEN EXISTS (SELECT 1 FROM `consent_history` WHERE `id` = NEW.`id` OR `rowid` = NEW.`rowid`)
BEGIN
	SELECT RAISE(ABORT, 'consent_history is append-only');
END;
