import { DocumentStatus, DocumentVersionCreator, documents } from '@cubicecho/s3-artifacts-mcp-db/schema';
import { resolveSelection } from '@vantreeseba/drizzle-graphql';
import { and, eq } from 'drizzle-orm';
import { assertObjectType, extendSchema, type GraphQLResolveInfo, type GraphQLSchema } from 'graphql';
import type { Context } from '../core/context.ts';
import { conflict, ErrorCode, errorMessage, withCode } from '../core/errors.ts';
import { parseOrThrow } from '../core/validation.ts';
import { typeNames } from '../graphql/naming.ts';
import { parentIdOf } from '../graphql/parent-id.ts';
import { describeStorageError } from '../storage/storage.ts';
import { artifactUrl } from './artifact.ts';
import { bucketStorageFor } from './bucket-storage.ts';
import { contentPath, signedContentUrl } from './content-url.ts';
import { createPendingDocument, type DocumentUploadInput, titleSchema } from './create.ts';
import { dismissDocumentMove, moveDocument } from './move.ts';
import { rekeyDocument } from './rekey.ts';
import { ownDocument } from './rows.ts';
import { scanBucket } from './scan.ts';
import { DOCUMENTS_SDL } from './sdl.ts';
import { listVersions } from './versions.ts';

// The owner's documents: starting an upload, scanning a bucket for files already in it, renaming, deleting,
// publishing at an artifact page (artifact.ts), and re-keying to revoke share links (rekey.ts). Reads are the
// generated `documents` / `document` fields, scoped by owner in tenancy.ts. The bytes travel through the
// content routes (upload.ts, download.ts), never through GraphQL.

/** The table's key in the Drizzle schema, which `resolveSelection` names it by. */
const DOCUMENTS_TABLE = 'documents';

/** What `createDocumentUpload` resolves to, before `DocumentUpload.document` reads the row. */
interface DocumentUploadResult {
  documentId: string;
  uploadPath: string;
}

/**
 * Answers with a document as the client selected it, relations included.
 *
 * @param ctx - The request.
 * @param info - The field's resolve info, whose selection is read.
 * @param id - The document.
 * @returns The row, shaped like a generated read's.
 */
function selectDocument(ctx: Context, info: GraphQLResolveInfo, id: string): Promise<unknown> {
  return resolveSelection(info, {
    db: ctx.db,
    table: DOCUMENTS_TABLE,
    context: ctx,
    typeNameMapper: typeNames,
    where: { id: { eq: id } },
    single: true,
  });
}

/**
 * Adds the document mutations, `DocumentUpload`, `BucketScan`, `Document.contentUrl` and `Document.artifactUrl` to the
 * schema.
 *
 * @param schema - The schema so far, which must already have a Mutation type and the generated `Document`.
 * @returns The extended schema.
 */
export function applyDocumentsExtension(schema: GraphQLSchema): GraphQLSchema {
  const extended = extendSchema(schema, DOCUMENTS_SDL);
  const mutations = assertObjectType(extended.getType('Mutation')).getFields();
  const documentFields = assertObjectType(extended.getType('Document')).getFields();
  const uploadFields = assertObjectType(extended.getType('DocumentUpload')).getFields();

  documentFields.contentUrl.resolve = async (
    parent: { id?: unknown },
    args: { download?: boolean | null },
    context: Context,
  ) => {
    // Read again rather than trusting the parent: the selection may not include the object key.
    const row = await ownDocument(context, parentIdOf(parent, 'Document.contentUrl'));
    return signedContentUrl(context.secrets, row, args.download ?? false);
  };

  documentFields.artifactUrl.resolve = async (parent: { id?: unknown }, _args: unknown, context: Context) => {
    // The parent holds only the selected columns, which may not include `published`.
    const row = await ownDocument(context, parentIdOf(parent, 'Document.artifactUrl'));
    return row.published ? artifactUrl(row.id, context.origin) : null;
  };

  uploadFields.document.resolve = (
    parent: DocumentUploadResult,
    _args: unknown,
    context: Context,
    info: GraphQLResolveInfo,
  ) => selectDocument(context, info, parent.documentId);

  mutations.createDocumentUpload.resolve = async (
    _parent: unknown,
    args: DocumentUploadInput,
    context: Context,
  ): Promise<DocumentUploadResult> => {
    const row = await createPendingDocument(context, args, DocumentVersionCreator.Owner);
    return { documentId: row.id, uploadPath: contentPath(row.id) };
  };

  mutations.renameDocument.resolve = async (
    _parent: unknown,
    args: { id: string; title: string },
    context: Context,
    info: GraphQLResolveInfo,
  ) => {
    const title = parseOrThrow(titleSchema, args.title);
    const row = await ownDocument(context, args.id);
    await context.db
      .update(documents)
      .set({ title })
      .where(and(eq(documents.id, row.id), eq(documents.userId, row.userId)));
    return selectDocument(context, info, row.id);
  };

  mutations.setDocumentPublished.resolve = async (
    _parent: unknown,
    args: { id: string; published: boolean },
    context: Context,
    info: GraphQLResolveInfo,
  ) => {
    const row = await ownDocument(context, args.id);
    const isPublishedTooEarly = args.published && row.status !== DocumentStatus.Ready;
    if (isPublishedTooEarly) {
      throw conflict('The upload has not finished, so there is nothing to publish yet.');
    }
    await context.db
      .update(documents)
      .set({ published: args.published })
      .where(and(eq(documents.id, row.id), eq(documents.userId, row.userId)));
    return selectDocument(context, info, row.id);
  };

  mutations.deleteDocument.resolve = async (_parent: unknown, args: { id: string }, context: Context) => {
    const row = await ownDocument(context, args.id);
    const storage = await bucketStorageFor(context, row.bucketId);
    const versions = await listVersions(context.db, row.id);
    const older = versions.map(({ objectKey }) => objectKey).filter((objectKey) => objectKey !== row.objectKey);
    let deleted = 0;
    // One key per call, which every service takes, and the served one last, so a refusal leaves the document whole.
    for (const objectKey of [...older, row.objectKey]) {
      try {
        // Deleting a key with nothing at it succeeds, so a document whose object is already gone goes quietly.
        await storage.delete([objectKey]);
      } catch (error) {
        const { code } = describeStorageError(error);
        console.error(`[documents] could not delete an object of ${row.id}: ${errorMessage(error)}`);
        const soFar =
          deleted === 0
            ? 'Nothing was deleted.'
            : `Only ${deleted} of its older versions were deleted. Try again for the rest.`;
        throw withCode(
          `The bucket refused to delete the file${code === null ? '' : ` (${code})`}. ${soFar}`,
          ErrorCode.StorageError,
          { errorCode: code },
        );
      }
      deleted += 1;
    }
    await context.db.delete(documents).where(and(eq(documents.id, row.id), eq(documents.userId, row.userId)));
    return true;
  };

  mutations.scanBucket.resolve = (_parent: unknown, args: { id: string }, context: Context) =>
    scanBucket(context, args.id);

  mutations.rekeyDocument.resolve = async (
    _parent: unknown,
    args: { id: string },
    context: Context,
    info: GraphQLResolveInfo,
  ) => selectDocument(context, info, (await rekeyDocument(context, args.id)).id);

  mutations.moveDocument.resolve = async (
    _parent: unknown,
    args: { id: string; bucketId: string },
    context: Context,
    info: GraphQLResolveInfo,
  ) => selectDocument(context, info, (await moveDocument(context, args.id, args.bucketId)).id);

  mutations.dismissDocumentMove.resolve = async (
    _parent: unknown,
    args: { id: string },
    context: Context,
    info: GraphQLResolveInfo,
  ) => selectDocument(context, info, (await dismissDocumentMove(context, args.id)).id);

  return extended;
}
