ALTER TABLE `local_pack_files` ADD `source` text DEFAULT 'modrinth' NOT NULL;--> statement-breakpoint
ALTER TABLE `local_packs` ADD `server_pack_source` text;