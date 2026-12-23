CREATE TYPE "document_version_creator" AS ENUM('owner', 'mcp');--> statement-breakpoint
CREATE TABLE "document_versions" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"user_id" uuid NOT NULL,
	"document_id" uuid NOT NULL,
	"number" integer NOT NULL,
	"object_key" text NOT NULL,
	"size" bigint NOT NULL,
	"sha256" text,
	"content_type" text NOT NULL,
	"label" text,
	"created_by" "document_version_creator" NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "documents" ADD COLUMN "live_version_id" uuid;--> statement-breakpoint
CREATE INDEX "idx_document_versions_user_id" ON "document_versions" ("user_id");--> statement-breakpoint
CREATE UNIQUE INDEX "uq_document_versions_document_id_number" ON "document_versions" ("document_id","number");--> statement-breakpoint
CREATE INDEX "idx_documents_live_version_id" ON "documents" ("live_version_id");--> statement-breakpoint
ALTER TABLE "document_versions" ADD CONSTRAINT "document_versions_user_id_users_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "document_versions" ADD CONSTRAINT "document_versions_document_id_documents_id_fkey" FOREIGN KEY ("document_id") REFERENCES "documents"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "documents" ADD CONSTRAINT "documents_live_version_id_document_versions_id_fkey" FOREIGN KEY ("live_version_id") REFERENCES "document_versions"("id");