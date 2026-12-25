import { useQuery } from '@apollo/client/react';
import { Link } from 'react-router';
import { CardLayout } from '@/components/card-layout';
import { DocumentPreviewCard, type PreviewDocument } from '@/components/domain/document-preview-card';
import { DocumentVersionsDocument, shownVersion } from '@/components/domain/document-versions';
import { Button } from '@/components/ui/button';
import { documentPath } from '@/lib/routes';

interface DocumentVersionPreviewProps {
  /** The document, whose type and size are its live version's. */
  document: PreviewDocument & { objectKey: string };
  /** The number of the version to show. One the document doesn't have shows the live version. */
  number: number;
}

/** The preview of one of a document's versions, saying so when it isn't the live one, with the way back to it. */
export function DocumentVersionPreview({ document, number }: DocumentVersionPreviewProps) {
  const isAskedFor = number > 0;
  const { data, loading } = useQuery(DocumentVersionsDocument, { variables: { id: document.id }, skip: !isAskedFor });
  const isFinding = isAskedFor && loading && data === undefined;
  if (isFinding) {
    return <CardLayout level={2} title="Preview" loading />;
  }
  const version = shownVersion(data?.document?.versions ?? [], number);
  const isLive = version === undefined || version.id === data?.document?.liveVersion?.id;
  if (isLive) {
    // Keyed by the object, so a re-key or another live version asks for a preview URL signed for the new key.
    return <DocumentPreviewCard key={document.objectKey} document={document} />;
  }
  const { contentType, size, objectKey } = version;
  return (
    <DocumentPreviewCard
      key={objectKey}
      document={{ ...document, contentType, size, version: number }}
      description={`Version ${number}, which is not the live one.`}
      actionSlot={
        <Button
          size="sm"
          variant="outline"
          content="Show the live version"
          linkSlot={<Link to={documentPath(document.id)} />}
        />
      }
    />
  );
}
