import { CombinedGraphQLErrors } from '@apollo/client/errors';
import { useApolloClient, useMutation, useQuery } from '@apollo/client/react';
import { useEffect, useRef, useState } from 'react';
import { Link, useNavigate, useParams, useSearchParams } from 'react-router';
import { graphql } from '@/__generated__';
import { ConfirmButton } from '@/components/confirm-button';
import { FolderInput } from '@/components/domain/app-icons';
import { DocumentDetailsCard } from '@/components/domain/document-details-card';
import { DocumentMoveStatus } from '@/components/domain/document-move-status';
import { DocumentShareLinks } from '@/components/domain/document-share-links';
import { DocumentTagsCard } from '@/components/domain/document-tags-card';
import { DocumentVersionPreview } from '@/components/domain/document-version-preview';
import { DocumentVersions } from '@/components/domain/document-versions';
import { MoveDocumentDialog } from '@/components/domain/move-document-dialog';
import { RenameDocumentDialog } from '@/components/domain/rename-document-dialog';
import { LoadState } from '@/components/load-state';
import { PageLayout } from '@/components/page-layout';
import { Alert } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { DownloadButton } from '@/components/ui/download-button';
import { ArrowLeft, FileText, Pencil, Trash2 } from '@/components/ui/icons';
import { fetchContentUrl } from '@/lib/content-url';
import { describeError, messageOf } from '@/lib/error-message';
import { joinStats } from '@/lib/format';
import { LIBRARY_QUERIES } from '@/lib/library';
import { FULL_WIDTH_BODY } from '@/lib/page';
import { queryLike } from '@/lib/query';
import { ROUTES, VERSION_PARAM } from '@/lib/routes';
import { SHARE_LINK_QUERIES } from '@/lib/share-links';

const DocumentDetail = graphql(`
  query DocumentDetail($id: UUID!) {
    document(where: { id: { eq: $id } }) {
      id
      title
      filename
      objectKey
      contentType
      size
      sha256
      status
      createdAt
      bucket {
        id
        slug
        name
      }
      tags {
        ...TagFields
      }
      ...MoveFields
    }
  }
`);

const RenameDocument = graphql(`
  mutation RenameDocument($id: UUID!, $title: String!) {
    renameDocument(id: $id, title: $title) {
      id
      title
    }
  }
`);

const DeleteDocument = graphql(`
  mutation DeleteDocument($id: UUID!) {
    deleteDocument(id: $id)
  }
`);

const MoveDocument = graphql(`
  mutation MoveDocument($id: UUID!, $bucketId: UUID!) {
    moveDocument(id: $id, bucketId: $bucketId) {
      id
      ...MoveFields
    }
  }
`);

const DismissDocumentMove = graphql(`
  mutation DismissDocumentMove($id: UUID!) {
    dismissDocumentMove(id: $id) {
      id
      ...MoveFields
    }
  }
`);

/** How often the page asks how far a move has got, in milliseconds. */
const MOVE_POLL_MS = 2000;

/** The code a row that is not there, or not the caller's, or not a UUID, answers with. */
const NOT_FOUND = 'NOT_FOUND';

/**
 * Whether a failed request is the server saying the document is not there.
 *
 * @param error - What the query failed with.
 * @returns True for `NOT_FOUND`.
 */
function isNotFound(error: unknown): boolean {
  return CombinedGraphQLErrors.is(error) && error.errors.some((entry) => entry.extensions?.code === NOT_FOUND);
}

/**
 * One document: its preview, its versions, its tags, its share links, its details, and Rename, Move, Download and Delete
 * in the header. A document that is not there, or not the owner's, is a not-found page rather than an error.
 *
 * @returns The document page.
 */
export function DocumentRoute() {
  const { id = '' } = useParams();
  const [params] = useSearchParams();
  const shownVersion = Number(params.get(VERSION_PARAM));
  const result = useQuery(DocumentDetail, { variables: { id } });
  const client = useApolloClient();
  const navigate = useNavigate();
  const [renaming, setRenaming] = useState(false);
  const [choosingBucket, setChoosingBucket] = useState(false);
  const [failure, setFailure] = useState<{ title: string; message: string } | null>(null);
  const [renameDocument] = useMutation(RenameDocument);
  const [moveDocument] = useMutation(MoveDocument);
  const [dismissMove] = useMutation(DismissDocumentMove);
  const [deleteDocument, deletion] = useMutation(DeleteDocument);

  const missing = isNotFound(result.error);
  // NOT_FOUND is the server's way of saying "no such document", which is the not-found rung.
  const query = missing ? { ...queryLike(result), isError: false, error: null } : queryLike(result);
  const document = missing ? null : result.data?.document;

  const move = document?.move;
  const isMoving = move != null && move.state !== 'failed';
  const wasMoving = useRef(false);
  const { startPolling, stopPolling } = result;
  useEffect(() => {
    if (isMoving) {
      startPolling(MOVE_POLL_MS);
      wasMoving.current = true;
      return stopPolling;
    }
    if (wasMoving.current) {
      // Over, one way or the other: the document is in another bucket, or a link that read as revoked is not.
      wasMoving.current = false;
      void client.refetchQueries({ include: [...LIBRARY_QUERIES, ...SHARE_LINK_QUERIES] });
    }
  }, [isMoving, startPolling, stopPolling, client]);

  async function dismiss(id: string) {
    setFailure(null);
    try {
      await dismissMove({ variables: { id } });
    } catch (error) {
      setFailure({ title: 'Could not dismiss it', message: messageOf(error) ?? 'The server refused it' });
    }
  }

  async function remove(id: string, title: string) {
    setFailure(null);
    try {
      await deleteDocument({ variables: { id } });
    } catch (error) {
      setFailure({ title: `Could not delete “${title}”`, message: messageOf(error) ?? 'The server refused it' });
      return;
    }
    void client.refetchQueries({ include: [...LIBRARY_QUERIES] });
    void navigate(ROUTES.documents);
  }

  const back = (
    <Button
      variant="outline"
      size="sm"
      iconSlot={<ArrowLeft />}
      content="Documents"
      linkSlot={<Link to={ROUTES.documents} />}
    />
  );

  if (!document) {
    return (
      <div className="p-4">
        <LoadState query={query} what="this document" record={document} notFoundLabel="Document not found" />
      </div>
    );
  }

  const isReady = document.status === 'ready';

  return (
    <>
      <PageLayout
        width="full"
        backSlot={back}
        iconSlot={<FileText />}
        title={document.title}
        description={joinStats(document.bucket.name, document.filename)}
        actionSlot={
          <>
            {/* Rename, Move and Delete are icons, so the four fit a phone's header on one line. */}
            <Button
              variant="outline"
              size="icon-sm"
              aria-label="Rename"
              hint="Change the title"
              iconSlot={<Pencil />}
              onClick={() => setRenaming(true)}
            />
            <Button
              variant="outline"
              size="icon-sm"
              aria-label="Move"
              hint="Move to another bucket"
              iconSlot={<FolderInput />}
              disabled={isReady === false || isMoving}
              onClick={() => setChoosingBucket(true)}
            />
            <DownloadButton
              size="sm"
              label="Download"
              filename={document.filename}
              disabled={isReady === false}
              href={() => fetchContentUrl(client, document.id, { download: true })}
              onError={(error) => setFailure({ title: 'Could not download it', message: describeError(error) })}
            />
            <ConfirmButton
              size="icon-sm"
              aria-label="Delete"
              hint="Delete the document and its file"
              iconSlot={<Trash2 />}
              loading={deletion.loading}
              title={`Delete “${document.title}”?`}
              description={`The file is removed from the bucket “${document.bucket.name}” as well as from this list. Nothing keeps a copy.`}
              onConfirm={() => void remove(document.id, document.title)}
            />
          </>
        }
        contentClassName={FULL_WIDTH_BODY}
        contentSlot={
          <div className="grid gap-4 pb-4">
            {failure && <Alert variant="destructive" title={failure.title} description={failure.message} />}
            {move && (
              <DocumentMoveStatus move={move} size={document.size} onDismiss={() => void dismiss(document.id)} />
            )}
            {isReady ? (
              <DocumentVersionPreview document={document} number={shownVersion} />
            ) : (
              <Alert
                variant="warning"
                title="This upload has not finished"
                description="Its bytes have not all reached the bucket. Upload the file again if it does not finish."
              />
            )}
            {isReady && (
              <DocumentVersions documentId={document.id} filename={document.filename} shownNumber={shownVersion} />
            )}
            <DocumentTagsCard document={document} />
            <DocumentShareLinks document={document} />
            <DocumentDetailsCard document={document} />
          </div>
        }
      />
      {choosingBucket && (
        <MoveDocumentDialog
          bucketId={document.bucket.id}
          onMove={(bucketId) => moveDocument({ variables: { id: document.id, bucketId } })}
          onClose={() => setChoosingBucket(false)}
        />
      )}
      {renaming && (
        <RenameDocumentDialog
          title={document.title}
          onRename={(title) => renameDocument({ variables: { id: document.id, title } })}
          onClose={() => setRenaming(false)}
        />
      )}
    </>
  );
}
