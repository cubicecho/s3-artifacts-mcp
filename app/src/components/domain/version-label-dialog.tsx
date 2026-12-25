import { useState } from 'react';
import { InputField, useAppForm } from '@/components/app-form';
import { DialogLayout } from '@/components/dialog-layout';
import { Alert } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { FormElement } from '@/components/ui/form-element';
import { messageOf } from '@/lib/error-message';

interface VersionLabelDialogProps {
  /** The version's number. */
  number: number;
  /** The label as it stands, which the field opens on. Empty for none. */
  label: string;
  /** Saves the trimmed label. The dialog closes once this resolves, and says why when it rejects. */
  onSave: (label: string) => Promise<unknown>;
  /** Called when the dialog should go away: saved, cancelled or dismissed. */
  onClose: () => void;
}

/** Labelling a version: a form in a dialog, mounted only while open. An empty label takes the label away. */
export function VersionLabelDialog({ number, label, onSave, onClose }: VersionLabelDialogProps) {
  const [refusal, setRefusal] = useState<string | undefined>();
  const form = useAppForm({
    defaultValues: { label },
    onSubmit: async ({ value }) => {
      setRefusal(undefined);
      try {
        await onSave(value.label.trim());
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
          if (!open) {
            onClose();
          }
        }}
        title={`Label version ${number}`}
        description="A few words to know the version by. Leave it empty for no label."
        hasUnsavedChanges={() => !form.state.isDefaultValue}
        contentSlot={
          <FormElement className="grid gap-4" onSubmit={() => form.handleSubmit()}>
            <InputField form={form} name="label" label="Label" autoFocus />
            {refusal && <Alert variant="destructive" title="Could not label it" description={refusal} />}
          </FormElement>
        }
        footerActionsSlot={(close) => (
          <>
            <Button variant="outline" content="Cancel" onClick={close} />
            <form.SubmitButton requireChanges />
          </>
        )}
      />
    </form.AppForm>
  );
}
