import { DocumentVersionCreator, documents, documentVersions } from '@cubicecho/s3-artifacts-mcp-db/schema';
import { resolveSelection } from '@vantreeseba/drizzle-graphql';
import { and, eq } from 'drizzle-orm';
import { assertObjectType, extendSchema, type GraphQLResolveInfo, type GraphQLSchema } from 'graphql';
import type { Context } from '../core/context.ts';
import { notFound } from '../core/errors.ts';
import { parseOrThrow } from '../core/validation.ts';
import { typeNames } from '../graphql/naming.ts';
import { parentIdOf } from '../graphql/parent-id.ts';
import { contentPath, signedContentUrl } from './content-url.ts';
import { createPendingDocument, type DocumentUploadInput, titleSchema } from './create.ts';
import { deleteDocument } from './delete.ts';
import { dismissDocumentMove, moveDocument } from './move.ts';
import { rekeyDocument } from './rekey.ts';
import { setLiveVersion } from './rollback.ts';
import { ownDocument, ownVersion, VERSION_NOT_FOUND } from './rows.ts';
import { scanBucket } from './scan.ts';
import { DOCUMENTS_SDL } from './sdl.ts';
import { asVersion, findVersion, versionLabelSchema } from './versions.ts';

// The owner's documents: starting an upload, scanning a bucket for files already in it, renaming, deleting
// (delete.ts), re-keying to revoke its share links (rekey.ts), going back to an earlier version (rollback.ts), and
// labelling one.
// Reads are the generated `documents` / `document` fields, scoped by owner in tenancy.ts. The bytes travel through
// the content routes (upload.ts, download.ts), never through GraphQL.

/** The table's key in the Drizzle schema, which `resolveSelection` names it by. */
const DOCUMENTS_TABLE = 'documents';
/** The versions table's key in the Drizzle schema. */
const VERSIONS_TABLE = 'documentVersions';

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
 * Adds the document mutations, `DocumentUpload`, `BucketScan` and `Document.contentUrl` to the schema.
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
    args: { download?: boolean | null; version?: number | null },
    context: Context,
  ) => {
    // Read again rather than trusting the parent: the selection may not include the object key.
    const row = await ownDocument(context, parentIdOf(parent, 'Document.contentUrl'));
    const download = args.download ?? false;
    const number = args.version ?? undefined;
    if (number === undefined) {
      return signedContentUrl(context.secrets, row, { download });
    }
    const version = await findVersion(context.db, row.id, number);
    if (version === null) {
      throw notFound(VERSION_NOT_FOUND);
    }
    return signedContentUrl(context.secrets, asVersion(row, version), { download, version: number });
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

  mutations.deleteDocument.resolve = async (_parent: unknown, args: { id: string }, context: Context) => {
    await deleteDocument(context, args.id);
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

  mutations.setLiveVersion.resolve = async (
    _parent: unknown,
    args: { id: string },
    context: Context,
    info: GraphQLResolveInfo,
  ) => selectDocument(context, info, (await setLiveVersion(context, args.id)).id);

  mutations.labelVersion.resolve = async (
    _parent: unknown,
    args: { id: string; label?: string | null },
    context: Context,
    info: GraphQLResolveInfo,
  ) => {
    const label = parseOrThrow(versionLabelSchema, args.label);
    const { version } = await ownVersion(context, args.id);
    await context.db
      .update(documentVersions)
      .set({ label })
      .where(and(eq(documentVersions.id, version.id), eq(documentVersions.userId, version.userId)));
    return resolveSelection(info, {
      db: context.db,
      table: VERSIONS_TABLE,
      context,
      typeNameMapper: typeNames,
      where: { id: { eq: version.id } },
      single: true,
    });
  };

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
