CREATE TABLE `settings` (
	`key` text PRIMARY KEY NOT NULL,
	`value` text NOT NULL
);
--> statement-breakpoint
ALTER TABLE `videos` ADD `audio_cleanup` integer DEFAULT false NOT NULL;