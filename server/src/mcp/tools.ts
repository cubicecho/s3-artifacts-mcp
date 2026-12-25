import { buffer } from 'node:stream/consumers';
import {
  type Bucket,
  type Document,
  type DocumentVersion,
  ShareLinkCreator,
  ShareLinkPermission,
} from '@cubicecho/s3-artifacts-mcp-db/schema';
import type { CallToolResult, McpServer } from '@cubicecho/server-kit/mcp';
import { z } from 'zod';
import { describeBytes } from '../app-settings/app-settings.ts';
import type { Context } from '../core/context.ts';
import { DOCUMENT_DEFAULTS, MCP_DEFAULTS, SHARE_LINK_DEFAULTS, TAG_DEFAULTS } from '../core/defaults.ts';
import { ErrorCode, errorMessage } from '../core/errors.ts';
import { bucketStorageFor } from '../documents/bucket-storage.ts';
import { asVersion, versionNumberSchema } from '../documents/versions.ts';
import { type CreatedShareLink, createShareLink } from '../share-links/create.ts';
import { expiryHoursSchema } from '../share-links/expiry.ts';
import { parseTagNames } from '../tags/names.ts';
import { tagByName } from '../tags/tagging.ts';
import {
  bucketDocumentTags,
  bucketTagCounts,
  bucketVersion,
  bucketVersionNumbers,
  currentBucket,
  listBucketDocuments,
  listBucketVersions,
  readyBucketDocument,
  requireWritable,
  TagMatch,
} from './access.ts';
import { isInlineBinary, isTextLike } from './content-types.ts';
import { StaleVersionError, updateText } from './updates.ts';
import { completeUpload, FILE_PLACEHOLDER, startUpload, uploadText } from './uploads.ts';

// The tools one bucket's endpoint offers. The read tools are always there; the write tools only when the bucket is
// `mcp_writable` as the request arrives, and each checks again when it runs. Every tool reads the bucket row afresh
// (access.ts), so switching MCP off or making the bucket read-only holds from the next call. Results are JSON, as
// text and as structured content, so an agent can read the share link's URL straight out of them.

/** The name the MCP server gives for itself. */
export const MCP_SERVER_NAME = 's3-artifacts-mcp';
/** The tools every endpoint offers. */
export const READ_TOOLS = ['list_documents', 'get_document', 'list_versions', 'list_tags'] as const;
/** The tools a writable bucket's endpoint offers as well. */
export const WRITE_TOOLS = [
  'upload_document',
  'create_upload',
  'complete_upload',
  'create_share_link',
  'tag_document',
  'update_document',
] as const;
/** Spaces a JSON result is indented by, so an agent and a person can both read it. */
const JSON_INDENT = 2;
/** Where an embedded resource says it came from. */
const RESOURCE_SCHEME = 's3a:';

const { pageSize, inlineTextBytes, inlineBinaryBytes, inlineUploadBytes, maxEditsPerUpdate, uploadUrlTtlMinutes } =
  MCP_DEFAULTS;
const { maxExpiryHours, labelMaxLength } = SHARE_LINK_DEFAULTS;
const { filenameMaxLength, contentTypeMaxLength, versionLabelMaxLength } = DOCUMENT_DEFAULTS;
const { nameMaxLength, maxTagsPerCall } = TAG_DEFAULTS;

/** What a share link is, for a tool description. */
const LINK_NATURE = 'The link opens straight from the bucket with no sign-in, and cannot be revoked before it expires.';
/** What every write tool that makes a link says: how the agent hands the result on. */
const HAND_OVER = `Give the user \`shareLink.url\` and say when it stops working (\`shareLink.expiresAt\`). ${LINK_NATURE}`;

/** What `get_document` says beside a version that isn't the live one. */
const NOT_LIVE_NOTE =
  'This is not the live version. Before an update, read the document without `version` and start from that.';

/** What the tools are handed: the call's context, as the key's owner, and the endpoint's bucket. */
export interface McpDeps {
  /** The call's context. `userId` is the API key's owner, and nothing an agent sends changes it. */
  ctx: Context;
  /** The key's owner. */
  userId: string;
  /** The endpoint's bucket, as it was when the request arrived. Each tool reads it again. */
  bucket: Bucket;
}

/** One block of a tool result's content. */
type ContentBlock = CallToolResult['content'][number];

/** A tool's answer: the JSON it returns, and any content that goes after it. */
interface ToolAnswer {
  data: Record<string, unknown>;
  more?: ContentBlock[];
  /** Set on a refusal whose data the model acts on. */
  isError?: boolean;
}

/** The share link to make along with an upload. Anything left out takes the owner's default. */
const shareSchema = z
  .object({
    permission: z
      .enum([ShareLinkPermission.View, ShareLinkPermission.Download])
      .optional()
      .describe('`view` opens the file in the browser; `download` saves it under its filename'),
    expiresInHours: expiryHoursSchema
      .optional()
      .describe(`Whole hours the link works, at most ${maxExpiryHours} (7 days, the most S3 allows)`),
    label: z.string().max(labelMaxLength).optional().describe('A note the owner sees beside the link'),
  })
  .describe("Also make a share link for the document. Fields left out take the owner's defaults");

/** Tags an agent names. Names are the owner's, matched ignoring case. */
const tagNamesSchema = z.array(z.string().max(nameMaxLength)).max(maxTagsPerCall);

/** Tags to put on a new document. A name the owner has no tag for makes one. */
const newTagsSchema = tagNamesSchema
  .optional()
  .describe('Tags to put on it, by name, ignoring case. One that does not exist yet is made; list_tags names them');

/** What a share link a tool made looks like to the agent. */
type ShareLinkView = Record<string, unknown>;

/**
 * A document as a tool shows it.
 *
 * @param document - The row.
 * @param tags - The names of its tags.
 * @param liveVersion - The number of the version it serves.
 * @returns Its id, names, type, size, hash, when it was added, its live version's number and its tags.
 */
function documentView(
  document: Document,
  tags: readonly string[],
  liveVersion: number | undefined,
): Record<string, unknown> {
  return {
    id: document.id,
    title: document.title,
    filename: document.filename,
    contentType: document.contentType,
    size: document.size,
    sha256: document.sha256,
    createdAt: document.createdAt.toISOString(),
    liveVersion,
    tags,
  };
}

/**
 * A version of a document as a tool shows it.
 *
 * @param version - The row.
 * @returns Its number, label, who added it and when, and its type, size and hash.
 */
function versionView(version: DocumentVersion): Record<string, unknown> {
  const { number, label, createdBy, createdAt, contentType, size, sha256 } = version;
  return { number, label, createdBy, createdAt: createdAt.toISOString(), contentType, size, sha256 };
}

/**
 * A new share link as a tool shows it.
 *
 * @param link - The row and the URL.
 * @returns Its URL, permission, expiry and label.
 */
function shareLinkView({ row, url }: CreatedShareLink): ShareLinkView {
  return { url, permission: row.permission, expiresAt: row.expiresAt.toISOString(), label: row.label };
}

/**
 * Runs a tool body and answers with what it returned. A failure is a result the model can read, never a transport
 * error.
 *
 * @param body - The tool's work.
 * @returns The result: the JSON as text and as structured content, then any further content.
 */
async function run(body: () => Promise<ToolAnswer>): Promise<CallToolResult> {
  try {
    const { data, more = [], isError = false } = await body();
    return {
      ...(isError ? { isError } : {}),
      content: [{ type: 'text', text: JSON.stringify(data, null, JSON_INDENT) }, ...more],
      structuredContent: data,
    };
  } catch (error) {
    return { isError: true, content: [{ type: 'text', text: errorMessage(error) }] };
  }
}

/**
 * What the server tells an agent about itself when it connects.
 *
 * @param bucket - The endpoint's bucket.
 * @returns The instructions.
 */
export function instructionsFor(bucket: Bucket): string {
  const reach = `Files in the owner's bucket "${bucket.name}". Only this bucket is reachable here.`;
  if (bucket.mcpWritable === false) {
    return `${reach} It is shared read-only: list_documents, get_document, list_versions and list_tags read it.`;
  }
  return (
    `${reach} To hand the user a file you made, store it here and give them a share link. ` +
    'Text you wrote yourself (markdown, HTML, CSV, JSON, code): upload_document with `share`. ' +
    'A file on disk (PDF, image, archive): create_upload, run the curl command it gives, then complete_upload with ' +
    `\`share\`. Either upload takes \`tags\`, by name, to file it; list_tags names the ones in use. ` +
    `To change a text document already here, update_document. Its permanent URL stays the same; a share link keeps the old text. ${HAND_OVER}`
  );
}

/**
 * Registers one bucket endpoint's tools on the server mcp-host built for this request. Stateless: everything lives in
 * Postgres and the bucket, so a server per request costs only the tool list.
 *
 * @param server - The fresh instance for this request.
 * @param deps - The call's context, the key's owner and the endpoint's bucket.
 */
export function registerTools(server: McpServer, { ctx, userId, bucket }: McpDeps): void {
  /** The bucket as it is now. */
  const reread = () => currentBucket(ctx.db, userId, bucket.id);
  /** The bucket as it is now, refusing when it is read-only. */
  const writable = async (): Promise<Bucket> => {
    const now = await reread();
    requireWritable(now);
    return now;
  };
  /** Documents as a tool shows them, with their tags as they are now. */
  const viewAll = async (now: Bucket, rows: readonly Document[]): Promise<Record<string, unknown>[]> => {
    const ids = rows.map(({ id }) => id);
    const [tags, numbers] = await Promise.all([
      bucketDocumentTags(ctx.db, now, ids),
      bucketVersionNumbers(ctx.db, now, rows),
    ]);
    return rows.map((row) => documentView(row, tags.get(row.id) ?? [], numbers.get(row.liveVersionId ?? '')));
  };
  /** One document as a tool shows it. */
  const view = async (now: Bucket, document: Document): Promise<Record<string, unknown>> => {
    const [shown] = await viewAll(now, [document]);
    return shown;
  };
  /** A document's bytes. */
  const readBytes = async (now: Bucket, document: Document): Promise<Buffer> => {
    const storage = await bucketStorageFor(ctx, now.id);
    return buffer(await storage.getStream(document.objectKey));
  };
  /** Puts the tags an upload named on its new document. */
  const tagNew = async (document: Document, names: readonly string[]): Promise<void> => {
    if (names.length > 0) {
      await tagByName(ctx.db, userId, document.id, { add: names });
    }
  };
  /** Makes the share link an upload asked for, if it asked for one. */
  const shareIfAsked = async (
    document: Document,
    share: z.infer<typeof shareSchema> | undefined,
  ): Promise<Record<string, unknown>> => {
    if (share === undefined) {
      return {};
    }
    const link = await createShareLink(ctx, { documentId: document.id, ...share }, ShareLinkCreator.Mcp);
    return { shareLink: shareLinkView(link) };
  };

  /** The answer to an update made from a version that is not live: the live one, for the agent to merge into. */
  const conflictAnswer = async (now: Bucket, error: StaleVersionError): Promise<ToolAnswer> => {
    const { document, message } = error;
    const data = { code: ErrorCode.Conflict, message, document: await view(now, document) };
    const isTooLargeToInline = document.size > inlineTextBytes;
    if (isTooLargeToInline) {
      return { isError: true, data: { ...data, note: tooLargeNote(document) } };
    }
    return { isError: true, data, more: [{ type: 'text', text: (await readBytes(now, document)).toString('utf8') }] };
  };

  server.registerTool(
    'list_documents',
    {
      title: 'List documents',
      description: `The documents in this bucket, newest first, ${pageSize} at most a call: id, title, filename, type, size, when each was added, its live version's number (\`liveVersion\`) and its tags. When there are more, \`nextCursor\` is set: pass it as \`cursor\` for the next page.`,
      inputSchema: z.object({
        title: z.string().trim().min(1).optional().describe('Only titles containing this, ignoring case'),
        contentType: z
          .string()
          .trim()
          .min(1)
          .optional()
          .describe('Only types starting with this, ignoring case: `image/` for every image, `application/pdf`'),
        tags: tagNamesSchema
          .optional()
          .describe('Only documents with these tags, by name, ignoring case. `match` says whether any or all'),
        match: z
          .enum([TagMatch.Any, TagMatch.All])
          .default(TagMatch.Any)
          .describe('`any` (the default): a document with at least one of `tags`. `all`: only one with every one'),
        limit: z.number().int().min(1).max(pageSize).default(pageSize),
        cursor: z.string().optional().describe('`nextCursor` from the page before'),
      }),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    (args) =>
      run(async () => {
        const now = await reread();
        const page = await listBucketDocuments(ctx.db, now, { ...args, tags: parseTagNames(args.tags ?? []) });
        return { data: { documents: await viewAll(now, page.documents), nextCursor: page.nextCursor } };
      }),
  );

  server.registerTool(
    'get_document',
    {
      title: 'Read a document',
      description: `One document's details, then its content: text up to ${describeBytes(inlineTextBytes)} as text, an image or PDF up to ${describeBytes(inlineBinaryBytes)} as an embedded resource. Anything larger or of another type comes back as its details and a note. It reads the live version unless \`version\` names another; list_versions names them.`,
      inputSchema: z.object({
        id: z.string().describe('The document id, from list_documents'),
        version: versionNumberSchema
          .optional()
          .describe("A version's number, from list_versions, to read that one. Leave it out before an update"),
      }),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    ({ id, version: number }) =>
      run(async () => {
        const now = await reread();
        const live = await readyBucketDocument(ctx.db, now, id);
        const version = number === undefined ? null : await bucketVersion(ctx.db, now, live.id, number);
        const isLive = version === null || version.id === live.liveVersionId;
        const document = isLive ? live : asVersion(live, version);
        const shown = await view(now, document);
        // `version` in place of `liveVersion`, which beside an older text would pass for an update's `baseVersion`.
        const details = isLive ? shown : { ...shown, liveVersion: undefined, version: version.number };
        const notes = isLive ? [] : [NOT_LIVE_NOTE];
        const answer = (more?: ContentBlock[]): ToolAnswer => {
          const hasNoNotes = notes.length === 0;
          const note = hasNoNotes ? {} : { note: notes.join(' ') };
          return { data: { document: details, ...note }, more };
        };
        const isText = isTextLike(document.contentType) && document.size <= inlineTextBytes;
        const isBinary = isInlineBinary(document.contentType) && document.size <= inlineBinaryBytes;
        const isDetailsOnly = !isText && !isBinary;
        if (isDetailsOnly) {
          notes.push(tooLargeNote(document));
          return answer();
        }
        const bytes = await readBytes(now, document);
        if (isText) {
          return answer([{ type: 'text', text: bytes.toString('utf8') }]);
        }
        const query = isLive ? '' : `?version=${version.number}`;
        const uri = `${RESOURCE_SCHEME}//${now.slug}/${document.id}${query}`;
        const resource = { uri, mimeType: document.contentType, blob: bytes.toString('base64') };
        return answer([{ type: 'resource', resource }]);
      }),
  );

  server.registerTool(
    'list_versions',
    {
      title: "List a document's versions",
      description: `The versions of a document in this bucket, newest first, ${pageSize} at most a call: each one's number, label, who added it (\`owner\` or \`mcp\`), when, type and size. \`liveVersion\` is the number of the one it serves, which is not always the newest: the owner can go back to an earlier one. Read one with get_document and its \`version\`. When there are more, \`nextCursor\` is set: pass it as \`cursor\` for the next page.`,
      inputSchema: z.object({
        id: z.string().describe('The document id, from list_documents'),
        limit: z.number().int().min(1).max(pageSize).default(pageSize),
        cursor: versionNumberSchema.optional().describe('`nextCursor` from the page before'),
      }),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    ({ id, ...page }) =>
      run(async () => {
        const now = await reread();
        const document = await readyBucketDocument(ctx.db, now, id);
        const [numbers, { versions, nextCursor }] = await Promise.all([
          bucketVersionNumbers(ctx.db, now, [document]),
          listBucketVersions(ctx.db, now, document.id, page),
        ]);
        const liveVersion = numbers.get(document.liveVersionId ?? '');
        return { data: { liveVersion, versions: versions.map(versionView), nextCursor } };
      }),
  );

  server.registerTool(
    'list_tags',
    {
      title: 'List tags',
      description:
        "The tags in use in this bucket, and the owner's unused ones, by name, with each one's colour and how many documents in this bucket carry it. A name matches ignoring case.",
      inputSchema: z.object({}),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    () =>
      run(async () => {
        return { data: { tags: await bucketTagCounts(ctx.db, await reread()) } };
      }),
  );

  if (bucket.mcpWritable === false) {
    return;
  }

  server.registerTool(
    'upload_document',
    {
      title: 'Upload text as a document',
      description: `Stores text you wrote (markdown, HTML, CSV, JSON, code) as a new document, up to ${describeBytes(inlineUploadBytes)} of UTF-8, and with \`share\` makes a share link for it in the same call. A text type with no charset is stored with \`charset=utf-8\`. For a file on disk, or anything binary, use create_upload. ${HAND_OVER}`,
      inputSchema: z.object({
        filename: z
          .string()
          .max(filenameMaxLength)
          .describe('What the file is called, with its extension: `report.md`'),
        contentType: z.string().max(contentTypeMaxLength).describe('Its MIME type: `text/markdown`, `text/html`'),
        text: z.string().describe('The whole file'),
        tags: newTagsSchema,
        share: shareSchema.optional(),
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    ({ share, tags = [], ...upload }) =>
      run(async () => {
        const names = parseTagNames(tags);
        const now = await writable();
        const document = await uploadText(ctx, now, upload);
        await tagNew(document, names);
        return { data: { document: await view(now, document), ...(await shareIfAsked(document, share)) } };
      }),
  );

  server.registerTool(
    'create_upload',
    {
      title: 'Start a file upload',
      description: `Starts uploading a file from your disk (a PDF, image, archive; anything binary or large): it answers with \`uploadUrl\`, a presigned PUT straight to the bucket that works for ${uploadUrlTtlMinutes} minutes, and \`curl\`, the command that sends the file to it. Replace ${FILE_PLACEHOLDER} with the file's path and run it, then call complete_upload with \`id\`. The PUT must send exactly \`headers\` and \`size\` bytes. Pass \`share\` to complete_upload, then give the user \`shareLink.url\` and say when it stops working (\`shareLink.expiresAt\`). ${LINK_NATURE}`,
      inputSchema: z.object({
        filename: z
          .string()
          .max(filenameMaxLength)
          .describe('What the file is called, with its extension: `chart.png`'),
        contentType: z.string().max(contentTypeMaxLength).describe('Its MIME type: `application/pdf`, `image/png`'),
        size: z.number().int().positive().describe("The file's exact length in bytes"),
        tags: newTagsSchema,
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    ({ tags = [], ...upload }) =>
      run(async () => {
        const names = parseTagNames(tags);
        const started = await startUpload(ctx, await writable(), upload);
        await tagNew(started.document, names);
        return {
          data: {
            id: started.document.id,
            uploadUrl: started.uploadUrl,
            expiresAt: started.expiresAt.toISOString(),
            headers: started.headers,
            curl: started.curl,
          },
        };
      }),
  );

  server.registerTool(
    'complete_upload',
    {
      title: 'Finish a file upload',
      description: `Finishes an upload once its file has been sent to the URL create_upload gave: the bucket's copy is checked against the size declared and hashed, and the document is ready. With \`share\` it also makes a share link. Calling it again on a finished upload answers the document again. ${HAND_OVER}`,
      inputSchema: z.object({
        id: z.string().describe('`id` from create_upload'),
        share: shareSchema.optional(),
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    ({ id, share }) =>
      run(async () => {
        const now = await writable();
        const document = await completeUpload(ctx, now, id);
        return { data: { document: await view(now, document), ...(await shareIfAsked(document, share)) } };
      }),
  );

  server.registerTool(
    'create_share_link',
    {
      title: 'Share a document',
      description: `Makes a share link for a document already in the bucket. Fields left out take the owner's defaults. ${HAND_OVER}`,
      inputSchema: z.object({ id: z.string().describe('The document id, from list_documents'), ...shareSchema.shape }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    ({ id, ...share }) =>
      run(async () => {
        const now = await writable();
        const document = await readyBucketDocument(ctx.db, now, id);
        return { data: { document: await view(now, document), ...(await shareIfAsked(document, share)) } };
      }),
  );

  server.registerTool(
    'tag_document',
    {
      title: 'Tag a document',
      description:
        'Puts tags on a document in this bucket and takes tags off it, by name, ignoring case. A name in `add` the owner has no tag for makes one; a name in `remove` that is not on it is no matter. Answers the document with its tags.',
      inputSchema: z.object({
        id: z.string().describe('The document id, from list_documents'),
        add: tagNamesSchema.optional().describe('Tags to put on it'),
        remove: tagNamesSchema.optional().describe('Tags to take off it'),
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    ({ id, add = [], remove = [] }) =>
      run(async () => {
        const names = { add: parseTagNames(add), remove: parseTagNames(remove) };
        const now = await writable();
        const document = await readyBucketDocument(ctx.db, now, id);
        await tagByName(ctx.db, userId, document.id, names);
        return { data: { document: await view(now, document) } };
      }),
  );

  server.registerTool(
    'update_document',
    {
      title: 'Update a text document',
      description: `Changes a text document in this bucket in place: the new text becomes its live version, and its id and permanent URL stay the same. Pass \`edits\` to change parts of it, or \`text\` to replace all of it, up to ${describeBytes(inlineUploadBytes)} of UTF-8. \`baseVersion\` is the \`liveVersion\` you read it at. If another version has gone live since, nothing is changed and the answer has code ${ErrorCode.Conflict} and the live text: merge your change into it and call again with its \`liveVersion\`. A share link made earlier keeps opening the version it was made for.`,
      inputSchema: z.object({
        id: z.string().describe('The document id, from list_documents'),
        baseVersion: z.number().int().positive().describe('The `liveVersion` your change was made from'),
        text: z.string().optional().describe('The whole new text. Leave it out when you pass `edits`'),
        edits: z
          .array(
            z.object({
              old_str: z.string().min(1).describe('Text to replace, exactly as it is, found in one place only'),
              new_str: z.string().describe('What goes there instead. Empty removes it'),
            }),
          )
          .min(1)
          .max(maxEditsPerUpdate)
          .optional()
          .describe('Replacements, applied in order, each to what the ones before it left. All are made, or none'),
        label: z
          .string()
          .trim()
          .min(1)
          .max(versionLabelMaxLength)
          .optional()
          .describe('A short note on what changed, kept with the version'),
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    ({ id, ...update }) =>
      run(async () => {
        const now = await writable();
        try {
          return { data: { document: await view(now, await updateText(ctx, now, id, update)) } };
        } catch (error) {
          if (error instanceof StaleVersionError) {
            return conflictAnswer(now, error);
          }
          throw error;
        }
      }),
  );
}

/**
 * Why `get_document` returned no content.
 *
 * @param document - The document.
 * @returns The note.
 */
function tooLargeNote(document: Document): string {
  const isText = isTextLike(document.contentType);
  if (isText) {
    return `It is ${describeBytes(document.size)}, past the ${describeBytes(inlineTextBytes)} returned inline.`;
  }
  if (isInlineBinary(document.contentType)) {
    return `It is ${describeBytes(document.size)}, past the ${describeBytes(inlineBinaryBytes)} returned inline.`;
  }
  return `A ${document.contentType} file is not returned inline; only text, images and PDFs are.`;
}
