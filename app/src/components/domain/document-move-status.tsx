import type { DocumentMoveState } from '@/__generated__/graphql';
import { FolderInput } from '@/components/domain/app-icons';
import { Alert } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { Progress } from '@/components/ui/progress';
import { formatBytes } from '@/lib/format';

/** A move as the page shows it. */
export interface ShownMove {
  state: DocumentMoveState;
  bytesCopied: number;
  error: string | null;
  toBucket: { name: string };
}

interface DocumentMoveStatusProps {
  move: ShownMove;
  /** The document's size, in bytes. */
  size: number;
  /** Forgets a failed move. */
  onDismiss: () => void;
}

/** What a move that is not over is doing. */
const DOING: Readonly<Record<Exclude<DocumentMoveState, 'failed'>, string>> = Object.freeze({
  copying: 'Its file is being copied. You can leave this page.',
  deleting: 'Its file is copied, and the old one is being deleted.',
  cleaning: 'The move did not work, and what was copied is being deleted.',
});

/** How far a document's move to another bucket has got, or why it did not work. */
export function DocumentMoveStatus({ move, size, onDismiss }: DocumentMoveStatusProps) {
  if (move.state === 'failed') {
    return (
      <Alert
        variant="destructive"
        title={`Could not move it to ${move.toBucket.name}`}
        description={move.error ?? 'The server did not say why.'}
        actionSlot={<Button variant="outline" size="sm" content="Dismiss" onClick={onDismiss} />}
      />
    );
  }
  const copied = `${formatBytes(move.bytesCopied)} of ${formatBytes(size)}`;
  return (
    <Alert
      variant="info"
      iconSlot={<FolderInput />}
      title={`Moving to ${move.toBucket.name}`}
      description={
        <div className="grid gap-2">
          <span>{DOING[move.state]}</span>
          {move.state === 'copying' && (
            <>
              <Progress value={move.bytesCopied} max={size} label="Move progress" valueLabel={copied} />
              <span>{copied}</span>
            </>
          )}
        </div>
      }
    />
  );
}
