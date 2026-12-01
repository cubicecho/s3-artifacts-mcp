import { useMutation } from '@apollo/client/react';
import { useState } from 'react';
import { graphql } from '@/__generated__';
import { InputField, useAppForm } from '@/components/app-form';
import { CardLayout } from '@/components/card-layout';
import { DialogLayout } from '@/components/dialog-layout';
import { LogOut } from '@/components/domain/app-icons';
import { PropertyList, PropertyRow } from '@/components/property-list';
import { Alert } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { FormElement } from '@/components/ui/form-element';
import { describeError } from '@/lib/error-message';
import { useSignOut } from '@/lib/sign-out';

const ChangeEmail = graphql(`
  mutation ChangeEmail($email: String!) {
    changeEmail(email: $email) {
      id
      email
      emailVerified
    }
  }
`);

/**
 * Changing the owner's address, which only an unverified one can be.
 *
 * @param email - The address as it stands.
 * @param onClose - Called when the dialog should go away.
 */
function ChangeEmailDialog({ email, onClose }: { email: string; onClose: () => void }) {
  const [changeEmail] = useMutation(ChangeEmail);
  const [refusal, setRefusal] = useState<string | null>(null);
  const form = useAppForm({
    defaultValues: { email },
    onSubmit: async ({ value }) => {
      setRefusal(null);
      try {
        await changeEmail({ variables: { email: value.email.trim() } });
        onClose();
      } catch (cause) {
        setRefusal(describeError(cause));
      }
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
        title="Change email"
        description="Nothing has verified this address yet, so it can still be changed. Signing in with an emailed link or a provider verifies it."
        hasUnsavedChanges={() => form.state.isDefaultValue === false}
        contentSlot={
          <FormElement className="grid gap-4" onSubmit={() => form.handleSubmit()}>
            <InputField
              form={form}
              name="email"
              label="Email"
              type="email"
              autoComplete="email"
              required
              validators={{ onSubmit: ({ value }) => (value.trim() ? undefined : 'Enter your email address') }}
            />
            {refusal ? <Alert variant="destructive" title="Could not change it" description={refusal} /> : null}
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

/**
 * Settings' account card: the owner's address, changeable while nothing has verified it, and signing out.
 *
 * @param email - The address.
 * @param emailVerified - Whether a link or a provider has shown it is the owner's.
 */
export function AccountCard({ email, emailVerified }: { email: string; emailVerified: boolean }) {
  const signOut = useSignOut();
  const [isChanging, setIsChanging] = useState(false);

  return (
    <CardLayout
      level={2}
      title="Account"
      description="You own this instance. Before signing out, make sure you can get back in: through a provider, an emailed link, or another device that is signed in."
      contentSlot={
        <>
          <PropertyList
            contentSlot={<PropertyRow label="Email" value={emailVerified ? email : `${email} (not verified)`} />}
          />
          {isChanging ? <ChangeEmailDialog email={email} onClose={() => setIsChanging(false)} /> : null}
        </>
      }
      footerActionsSlot={
        <>
          {emailVerified ? null : (
            <Button variant="outline" content="Change email" onClick={() => setIsChanging(true)} />
          )}
          <Button variant="outline" iconSlot={<LogOut />} content="Sign out" onClick={signOut} />
        </>
      }
    />
  );
}
