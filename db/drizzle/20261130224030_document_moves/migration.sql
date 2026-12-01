CREATE TYPE "document_move_state" AS ENUM('copying', 'deleting', 'cleaning', 'failed');--> statement-breakpoint
CREATE TABLE "document_moves" (
	"id" uuid PRIMARY KEY,
	"user_id" uuid NOT NULL,
	"document_id" uuid,
	"from_bucket_id" uuid NOT NULL,
	"to_bucket_id" uuid NOT NULL,
	"from_key" text NOT NULL,
	"to_key" text NOT NULL,
	"state" "document_move_state" DEFAULT 'copying'::"document_move_state" NOT NULL,
	"bytes_copied" bigint DEFAULT 0 NOT NULL,
	"error" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE INDEX "idx_document_moves_user_id" ON "document_moves" ("user_id");--> statement-breakpoint
CREATE UNIQUE INDEX "uq_document_moves_document_id" ON "document_moves" ("document_id");--> statement-breakpoint
CREATE INDEX "idx_document_moves_from_bucket_id" ON "document_moves" ("from_bucket_id");--> statement-breakpoint
CREATE INDEX "idx_document_moves_to_bucket_id" ON "document_moves" ("to_bucket_id");--> statement-breakpoint
ALTER TABLE "document_moves" ADD CONSTRAINT "document_moves_user_id_users_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "document_moves" ADD CONSTRAINT "document_moves_document_id_documents_id_fkey" FOREIGN KEY ("document_id") REFERENCES "documents"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "document_moves" ADD CONSTRAINT "document_moves_from_bucket_id_buckets_id_fkey" FOREIGN KEY ("from_bucket_id") REFERENCES "buckets"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "document_moves" ADD CONSTRAINT "document_moves_to_bucket_id_buckets_id_fkey" FOREIGN KEY ("to_bucket_id") REFERENCES "buckets"("id") ON DELETE CASCADE;