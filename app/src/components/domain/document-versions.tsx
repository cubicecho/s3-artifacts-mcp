import { useMutation, useQuery } from '@apollo/client/react';
import { useState } from 'react';
import { graphql } from '@/__generated__';
import type { DocumentVersionCreator, DocumentVersionsQuery } from '@/__generated__/graphql';
import { CardLayout } from '@/components/card-layout';
import { List } from '@/components/list';
import { ListItem } from '@/components/list-item';
import { LoadState } from '@/components/load-state';
import { Alert } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { CircleCheck } from '@/components/ui/icons';
import { VERSION_LIST_DEFAULTS } from '@/defaults';
import { messageOf } from '@/lib/error-message';
import { formatBytes, formatDateTime, joinStats } from '@/lib/format';
import { queryLike } from '@/lib/query';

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

/** Who added a version, as the list says it. */
const CREATOR_LABELS = {
  owner: 'Added by you',
  mcp: 'Added by an MCP client',
} satisfies Record<DocumentVersionCreator, string>;

/** One of a document's versions, as the page reads it. */
export type ListedVersion = NonNullable<DocumentVersionsQuery['document']>['versions'][number];

interface VersionRowProps {
  version: ListedVersion;
  isLive: boolean;
  /** Another version is being made live, so this one cannot be. */
  busy: boolean;
  onMakeLive: () => void;
}

/** One version: its number and label, who added it, its size and when, and Make live unless it is the live one. */
function VersionRow({ version, isLive, busy, onMakeLive }: VersionRowProps) {
  const name = `Version ${version.number}`;
  return (
    <ListItem
      title={joinStats(name, version.label)}
      description={joinStats(
        CREATOR_LABELS[version.createdBy],
        formatBytes(version.size),
        formatDateTime(version.createdAt),
      )}
      meta={isLive && <LiveBadge />}
      actionSlot={
        !isLive && (
          <Button
            size="sm"
            variant="outline"
            content="Make live"
            aria-label={`Make live: ${name}`}
            disabled={busy}
            onClick={onMakeLive}
          />
        )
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

/**
 * A document's versions, newest first, with Make live to go back to an earlier one. Only which version is live
 * changes, and the same button undoes it.
 */
export function DocumentVersions({ documentId }: { documentId: string }) {
  const result = useQuery(DocumentVersionsDocument, { variables: { id: documentId } });
  const [setLiveVersion, rollback] = useMutation(SetLiveVersion);
  const [showingAll, setShowingAll] = useState(false);
  const [refusal, setRefusal] = useState<{ title: string; message: string } | null>(null);

  const versions = result.data?.document?.versions ?? [];
  const liveVersionId = result.data?.document?.liveVersion?.id;
  const listed = showingAll ? versions : versions.slice(0, maxListed);
  const hasMore = listed.length < versions.length;

  async function makeLive(version: ListedVersion) {
    setRefusal(null);
    try {
      await setLiveVersion({ variables: { id: version.id } });
    } catch (error) {
      setRefusal({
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
          {refusal && <Alert variant="destructive" title={refusal.title} description={refusal.message} />}
          {versions.length === 0 ? (
            <LoadState compact query={queryLike(result)} what="the versions" count={versions.length} />
          ) : (
            <List
              label="Versions"
              contentSlot={listed.map((version) => (
                <VersionRow
                  key={version.id}
                  version={version}
                  isLive={version.id === liveVersionId}
                  busy={rollback.loading}
                  onMakeLive={() => void makeLive(version)}
                />
              ))}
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
        </div>
      }
    />
  );
}
