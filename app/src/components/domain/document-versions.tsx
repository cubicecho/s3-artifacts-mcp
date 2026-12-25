import { useApolloClient, useMutation, useQuery } from '@apollo/client/react';
import { useState } from 'react';
import { Link } from 'react-router';
import { graphql } from '@/__generated__';
import type { DocumentVersionCreator, DocumentVersionsQuery } from '@/__generated__/graphql';
import { CardLayout } from '@/components/card-layout';
import { VersionLabelDialog } from '@/components/domain/version-label-dialog';
import { List } from '@/components/list';
import { ListItem } from '@/components/list-item';
import { LoadState } from '@/components/load-state';
import { Alert } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { DownloadButton } from '@/components/ui/download-button';
import { CircleCheck, Eye, Pencil } from '@/components/ui/icons';
import { VERSION_LIST_DEFAULTS } from '@/defaults';
import { fetchContentUrl } from '@/lib/content-url';
import { describeError, messageOf } from '@/lib/error-message';
import { formatBytes, formatDateTime, joinStats } from '@/lib/format';
import { queryLike } from '@/lib/query';
import { documentPath, documentVersionPath } from '@/lib/routes';

const { maxListed } = VERSION_LIST_DEFAULTS;

/** A document's versions, newest first, and which one it serves. */
export const DocumentVersionsDocument = graphql(`
  query DocumentVersions($id: UUID!) {
    document(where: { id: { eq: $id } }) {
      id
      liveVersion {
        id
      }
      versions(orderBy: { number: { direction: desc, priority: 1 } }) {
        id
        number
        label
        objectKey
        contentType
        size
        createdBy
        createdAt
      }
    }
  }
`);

/** The document's own columns are the live version's, so they are read back with it. */
const SetLiveVersion = graphql(`
  mutation SetLiveVersion($id: UUID!) {
    setLiveVersion(id: $id) {
      id
      objectKey
      contentType
      size
      sha256
      liveVersion {
        id
      }
    }
  }
`);

const LabelVersion = graphql(`
  mutation LabelVersion($id: UUID!, $label: String) {
    labelVersion(id: $id, label: $label) {
      id
      label
    }
  }
`);

/** Who added a version, as the list says it. */
const CREATOR_LABELS = {
  owner: 'Added by you',
  mcp: 'Added by an MCP client',
} satisfies Record<DocumentVersionCreator, string>;

/** One of a document's versions, as the page reads it. */
export type ListedVersion = NonNullable<DocumentVersionsQuery['document']>['versions'][number];

/**
 * Finds the version a page is asked to show.
 *
 * @param versions - The document's versions.
 * @param number - The number asked for. `NaN` and 0, which no version has, for none.
 * @returns The version, or undefined when the document has none of that number.
 */
export function shownVersion(versions: readonly ListedVersion[], number: number): ListedVersion | undefined {
  return versions.find((version) => version.number === number);
}

interface VersionRowProps {
  version: ListedVersion;
  /** Where the page shows it. */
  path: string;
  isLive: boolean;
  /** The preview shows it. */
  isShown: boolean;
  /** Another version is being made live, so this one cannot be. */
  busy: boolean;
  /** The name it is downloaded under. */
  filename: string;
  /** Asks for a URL that downloads it. */
  downloadUrl: () => Promise<string>;
  onDownloadError: (error: unknown) => void;
  onLabel: () => void;
  onMakeLive: () => void;
}

/**
 * One version, which opens in the preview: its number and label, who added it, its size and when. Every one can be
 * labelled and downloaded, and any but the live one made live.
 */
function VersionRow(props: VersionRowProps) {
  const { version, path, isLive, isShown, busy, filename, downloadUrl, onDownloadError, onLabel, onMakeLive } = props;
  const name = `Version ${version.number}`;
  return (
    <ListItem
      title={joinStats(name, version.label)}
      description={joinStats(
        CREATOR_LABELS[version.createdBy],
        formatBytes(version.size),
        formatDateTime(version.createdAt),
      )}
      meta={isLive ? <LiveBadge /> : isShown && <ShownBadge />}
      selected={isShown}
      linkSlot={<Link to={path} />}
      actionSlot={
        <>
          {!isLive && (
            <Button
              size="sm"
              variant="outline"
              content="Make live"
              aria-label={`Make live: ${name}`}
              disabled={busy}
              onClick={onMakeLive}
            />
          )}
          <Button
            size="icon-sm"
            variant="outline"
            aria-label={`Label ${name}`}
            iconSlot={<Pencil aria-hidden />}
            onClick={onLabel}
          />
          <DownloadButton label={`Download ${name}`} filename={filename} href={downloadUrl} onError={onDownloadError} />
        </>
      }
    />
  );
}

/** Marks the version the document serves, as a word and an icon. */
function LiveBadge() {
  return (
    <Badge variant="outline">
      <CircleCheck aria-hidden className="text-positive" />
      Live
    </Badge>
  );
}

/** Marks the version in the preview when it isn't the live one. */
function ShownBadge() {
  return (
    <Badge variant="outline">
      <Eye aria-hidden />
      Shown
    </Badge>
  );
}

interface DocumentVersionsProps {
  documentId: string;
  /** The name each version is downloaded under. */
  filename: string;
  /** The number of the version the page is asked to show. One the document doesn't have shows the live version. */
  shownNumber: number;
}

/**
 * A document's versions, newest first, with Make live to go back to an earlier one. Only which version is live
 * changes, and the same button undoes it.
 */
export function DocumentVersions({ documentId, filename, shownNumber }: DocumentVersionsProps) {
  const client = useApolloClient();
  const result = useQuery(DocumentVersionsDocument, { variables: { id: documentId } });
  const [setLiveVersion, rollback] = useMutation(SetLiveVersion);
  const [labelVersion] = useMutation(LabelVersion);
  const [labelling, setLabelling] = useState<ListedVersion | null>(null);
  const [showingAll, setShowingAll] = useState(false);
  const [failure, setFailure] = useState<{ title: string; message: string } | null>(null);

  const versions = result.data?.document?.versions ?? [];
  const liveVersionId = result.data?.document?.liveVersion?.id;
  const shown = shownVersion(versions, shownNumber);
  const shownId = shown?.id ?? liveVersionId;
  const listed = showingAll ? versions : versions.slice(0, maxListed);
  const hasNoVersions = versions.length === 0;
  const hasMore = listed.length < versions.length;

  async function makeLive(version: ListedVersion) {
    setFailure(null);
    try {
      await setLiveVersion({ variables: { id: version.id } });
    } catch (error) {
      setFailure({
        title: `Could not make version ${version.number} live`,
        message: messageOf(error) ?? 'The server refused it',
      });
    }
  }

  return (
    <CardLayout
      level={2}
      title="Versions"
      description="The document and its permanent link serve the live version. Share links keep the version they were made for."
      contentSlot={
        <div className="grid gap-4">
          {failure && <Alert variant="destructive" title={failure.title} description={failure.message} />}
          {hasNoVersions ? (
            <LoadState compact query={queryLike(result)} what="the versions" count={versions.length} />
          ) : (
            <List
              label="Versions"
              contentSlot={listed.map((version) => {
                const isLive = version.id === liveVersionId;
                return (
                  <VersionRow
                    key={version.id}
                    version={version}
                    path={isLive ? documentPath(documentId) : documentVersionPath(documentId, version.number)}
                    isLive={isLive}
                    isShown={version.id === shownId}
                    busy={rollback.loading}
                    filename={filename}
                    downloadUrl={() => fetchContentUrl(client, documentId, { download: true, version: version.number })}
                    onDownloadError={(error) =>
                      setFailure({
                        title: `Could not download version ${version.number}`,
                        message: describeError(error),
                      })
                    }
                    onLabel={() => setLabelling(version)}
                    onMakeLive={() => void makeLive(version)}
                  />
                );
              })}
            />
          )}
          {hasMore && (
            <Button
              variant="outline"
              size="sm"
              className="justify-self-start"
              content={`Show all ${versions.length} versions`}
              onClick={() => setShowingAll(true)}
            />
          )}
          {labelling && (
            <VersionLabelDialog
              number={labelling.number}
              label={labelling.label ?? ''}
              onSave={(label) => labelVersion({ variables: { id: labelling.id, label } })}
              onClose={() => setLabelling(null)}
            />
          )}
        </div>
      }
    />
  );
}
