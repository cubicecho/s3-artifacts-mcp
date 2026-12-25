ALTER TABLE "app_settings" ADD COLUMN "keep_versions" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "document_versions" ADD COLUMN "pruned_at" timestamp with time zone;