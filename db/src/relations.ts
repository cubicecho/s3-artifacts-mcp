import { defineRelations } from 'drizzle-orm';
import * as schema from './schema.ts';

/**
 * How the tables relate. drizzle-graphql reads this config, not the table list, so a table
 * with no entry here gets no relation fields in the API.
 */
export const relations = defineRelations(schema, (r) => ({
  users: {
    buckets: r.many.buckets(),
    documents: r.many.documents(),
    shareLinks: r.many.shareLinks(),
    tags: r.many.tags(),
  },
  buckets: {
    user: r.one.users({ from: r.buckets.userId, to: r.users.id, optional: false }),
    documents: r.many.documents(),
  },
  documents: {
    user: r.one.users({ from: r.documents.userId, to: r.users.id, optional: false }),
    bucket: r.one.buckets({ from: r.documents.bucketId, to: r.buckets.id, optional: false }),
    shareLinks: r.many.shareLinks(),
    versions: r.many.documentVersions({ alias: 'versions' }),
    // Null while the document is pending.
    liveVersion: r.one.documentVersions({
      from: r.documents.liveVersionId,
      to: r.documentVersions.id,
      alias: 'liveVersion',
    }),
    // Null unless it is on its way to another bucket, or a move of it failed.
    move: r.one.documentMoves({ from: r.documents.id, to: r.documentMoves.documentId }),
    // Through the links, for reading and for filtering (`documents(where: { tags: … })`).
    tags: r.many.tags({
      from: r.documents.id.through(r.documentTags.documentId),
      to: r.tags.id.through(r.documentTags.tagId),
    }),
  },
  documentMoves: {
    user: r.one.users({ from: r.documentMoves.userId, to: r.users.id, optional: false }),
    document: r.one.documents({ from: r.documentMoves.documentId, to: r.documents.id }),
    fromBucket: r.one.buckets({ from: r.documentMoves.fromBucketId, to: r.buckets.id, optional: false }),
    toBucket: r.one.buckets({ from: r.documentMoves.toBucketId, to: r.buckets.id, optional: false }),
  },
  documentVersions: {
    user: r.one.users({ from: r.documentVersions.userId, to: r.users.id, optional: false }),
    document: r.one.documents({
      from: r.documentVersions.documentId,
      to: r.documents.id,
      optional: false,
      alias: 'versions',
    }),
  },
  shareLinks: {
    user: r.one.users({ from: r.shareLinks.userId, to: r.users.id, optional: false }),
    document: r.one.documents({ from: r.shareLinks.documentId, to: r.documents.id, optional: false }),
  },
  tags: {
    user: r.one.users({ from: r.tags.userId, to: r.users.id, optional: false }),
    // `documentsAggregate` on it is how many documents carry the tag.
    documents: r.many.documents({
      from: r.tags.id.through(r.documentTags.tagId),
      to: r.documents.id.through(r.documentTags.documentId),
    }),
  },
  documentTags: {
    user: r.one.users({ from: r.documentTags.userId, to: r.users.id, optional: false }),
    document: r.one.documents({ from: r.documentTags.documentId, to: r.documents.id, optional: false }),
    tag: r.one.tags({ from: r.documentTags.tagId, to: r.tags.id, optional: false }),
  },
}));
