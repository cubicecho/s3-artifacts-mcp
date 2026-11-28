import { Link } from 'react-router';
import { CardLayout } from '@/components/card-layout';
import { PropertyList, PropertyRow } from '@/components/property-list';
import { formatAgo, formatBytes, formatCount, formatDateTime } from '@/lib/format';
import { bucketDocumentsPath } from '@/lib/routes';

/** What the card says about a document. */
export interface DetailsDocument {
  filename: string;
  contentType: string;
  size: number;
  objectKey: string;
  sha256: string | null;
  createdAt: string;
  bucket: { slug: string; name: string };
}

interface DocumentDetailsCardProps {
  document: DetailsDocument;
}

/**
 * The facts about a document that are not its content: the file it was uploaded as, where it is
 * kept, and what it hashes to.
 *
 * @param props - The document.
 * @returns The card.
 */
export function DocumentDetailsCard({ document }: DocumentDetailsCardProps) {
  return (
    <CardLayout
      level={2}
      title="Details"
      contentSlot={
        <PropertyList
          contentSlot={
            <>
              <PropertyRow label="Filename" value={document.filename} valueClassName="break-all" />
              <PropertyRow label="Type" value={document.contentType} code />
              <PropertyRow label="Size" value={formatBytes(document.size)} hint={formatCount(document.size, 'byte')} />
              <PropertyRow
                label="Bucket"
                value={
                  <Link
                    className="text-foreground underline underline-offset-2"
                    to={bucketDocumentsPath(document.bucket.slug)}
                  >
                    {document.bucket.name}
                  </Link>
                }
              />
              <PropertyRow
                label="Object key"
                value={document.objectKey}
                code
                copyValue={document.objectKey}
                copyLabel="Copy object key"
              />
              <PropertyRow
                label="SHA-256"
                value={document.sha256 ?? '—'}
                code={document.sha256 !== null}
                copyValue={document.sha256 ?? undefined}
                copyLabel="Copy SHA-256"
              />
              <PropertyRow
                label="Uploaded"
                value={formatDateTime(document.createdAt)}
                hint={formatAgo(document.createdAt)}
              />
            </>
          }
        />
      }
    />
  );
}
