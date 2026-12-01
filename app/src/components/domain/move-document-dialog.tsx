import { useQuery } from '@apollo/client/react';
import { useState } from 'react';
import { SelectField, useAppForm } from '@/components/app-form';
import { DialogLayout } from '@/components/dialog-layout';
import { Alert } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { FormElement } from '@/components/ui/form-element';
import { messageOf } from '@/lib/error-message';
import { Library, sortBuckets } from '@/lib/library';

interface MoveDocumentDialogProps {
  /** The bucket the document is in, which is not offered. */
  bucketId: string;
  /** Starts the move. The dialog closes once this resolves, and says why when it rejects. */
  onMove: (bucketId: string) => Promise<unknown>;
  /** Called when the dialog should go away: started, cancelled or dismissed. */
  onClose: () => void;
}

/**
 * Picks the bucket a document moves to, and says what the move costs before it starts. Mounted only while open, so
 * each opening starts with nothing picked.
 */
export function MoveDocumentDialog({ bucketId, onMove, onClose }: MoveDocumentDialogProps) {
  const [refusal, setRefusal] = useState<string | undefined>();
  const result = useQuery(Library);
  const others = sortBuckets(result.data?.buckets ?? []).filter((bucket) => bucket.id !== bucketId);
  const hasNowhereToGo = result.data !== undefined && others.length === 0;
  const bucketsFailed = result.error !== undefined && result.data === undefined;

  const form = useAppForm({
    defaultValues: { bucketId: '' },
    onSubmit: async ({ value }) => {
      setRefusal(undefined);
      try {
        await onMove(value.bucketId);
      } catch (error) {
        setRefusal(messageOf(error) ?? 'The server refused it');
        return;
      }
      onClose();
    },
  });

  return (
    <form.AppForm>
      <DialogLayout
        open
        onOpenChange={(open) => {
          if (open === false) {
            onClose();
          }
        }}
        title="Move document"
        description="Its file is copied to another bucket, then deleted from this one. Its title and tags stay."
        hasUnsavedChanges={() => form.state.isDefaultValue === false}
        contentSlot={
          <FormElement className="grid gap-4" onSubmit={() => form.handleSubmit()}>
            <SelectField
              form={form}
              name="bucketId"
              label="Move to"
              placeholder="Choose a bucket"
              required
              options={others.map((bucket) => ({ value: bucket.id, label: bucket.name }))}
              validators={{ onSubmit: ({ value }) => (value === '' ? 'Choose a bucket' : undefined) }}
            />
            {hasNowhereToGo && (
              <Alert title="There is no other bucket" description="Add one in Settings → Buckets to move it there." />
            )}
            {bucketsFailed && (
              <Alert
                variant="destructive"
                title="Could not load your buckets"
                description={messageOf(result.error) ?? 'The server refused it'}
              />
            )}
            <Alert
              variant="warning"
              title="Every share link for it stops working"
              description="MCP clients will find it at the other bucket’s endpoint, and no longer at this one’s."
            />
            {refusal && <Alert variant="destructive" title="Could not move it" description={refusal} />}
          </FormElement>
        }
        footerActionsSlot={(close) => (
          <>
            <Button variant="outline" content="Cancel" onClick={close} />
            <form.SubmitButton requireChanges createLabel="Move" loadingLabel="Starting…" />
          </>
        )}
      />
    </form.AppForm>
  );
}
