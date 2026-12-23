-- Every document gets its version 1, at the key its bytes are at now. Who uploaded them was never recorded, so they
-- are all the owner's.
INSERT INTO "document_versions" ("user_id", "document_id", "number", "object_key", "size", "sha256", "content_type", "created_by", "created_at")
SELECT "user_id", "id", 1, "object_key", "size", "sha256", "content_type", 'owner', "created_at" FROM "documents";
--> statement-breakpoint
-- A pending document has no live version until its bytes arrive.
UPDATE "documents" SET "live_version_id" = "document_versions"."id"
FROM "document_versions"
WHERE "document_versions"."document_id" = "documents"."id" AND "documents"."status" = 'ready';
