import { useMutation, useQuery } from '@apollo/client/react';
import { useState } from 'react';
import { Navigate, useNavigate, useSearchParams } from 'react-router';
import { graphql } from '@/__generated__';
import { InputField, useAppForm } from '@/components/app-form';
import { CenteredCardLayout } from '@/components/centered-card-layout';
import { AfterSetup, SetupInstance } from '@/components/domain/setup-instance';
import { LoadState } from '@/components/load-state';
import { Alert } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { FormElement } from '@/components/ui/form-element';
import { FileText, Info } from '@/components/ui/icons';
import { ThemePicker } from '@/components/ui/theme-picker';
import { APP_NAME } from '@/consts';
import { getToken } from '@/lib/auth';
import { OWNER_REFUSAL_TITLE, ownerRefusalDescription, ownerRefusalOf } from '@/lib/owner';
import { queryLike } from '@/lib/query';
import { ROUTES } from '@/lib/routes';

const RequestSignIn = graphql(`
  mutation RequestSignIn($email: String!) {
    requestSignIn(email: $email)
  }
`);

/** What `?error=sso_off` means: the provider's button was followed after it was disconnected. */
const SSO_OFF = 'sso_off';

const SignInOptions = graphql(`
  query SignInOptions {
    authConfig {
      hasOwner
      magicLink
      setup {
        needsCode
        codeIsInLog
        endsAt
      }
      ssoProviders {
        providerId
        name
        signInPath
      }
    }
  }
`);

/** What to do with no provider, no email and no session on this device. */
const NO_WAY_IN =
  'Open a sign-in link from a device that is signed in (Settings, under Auth). If there is none, whoever runs the server can make one with: node server/src/recover.ts';

/**
 * Asks for an address and emails it a link.
 *
 * @param onSent - Called with the address once the link is on its way.
 */
function EmailLinkForm({ onSent }: { onSent: (email: string) => void }) {
  const [requestLink, { error }] = useMutation(RequestSignIn);
  const refusal = ownerRefusalOf(error);
  const form = useAppForm({
    defaultValues: { email: '' },
    onSubmit: async ({ value }) => {
      const { data } = await requestLink({ variables: { email: value.email } }).catch(() => ({ data: undefined }));
      if (data?.requestSignIn) {
        onSent(value.email);
      }
    },
  });

  return (
    <form.AppForm>
      <FormElement onSubmit={() => form.handleSubmit()} className="gap-4">
        {refusal ? (
          <Alert variant="destructive" title={OWNER_REFUSAL_TITLE} description={ownerRefusalDescription(refusal)} />
        ) : error ? (
          <Alert variant="destructive" title="Could not send the sign-in link" description={error.message} />
        ) : null}
        <InputField
          form={form}
          name="email"
          label="Email"
          type="email"
          autoComplete="email"
          required
          validators={{ onSubmit: ({ value }) => (value.trim() ? undefined : 'Enter your email address') }}
        />
        <form.SubmitButton createLabel="Send sign-in link" loadingLabel="Sending…" />
      </FormElement>
    </form.AppForm>
  );
}

/**
 * The way in. An instance nobody owns is set up here (`SetupInstance`), and its new owner is offered a provider to
 * pair before going on. After that it is sign-in: a button for each OIDC provider, and an emailed link where the
 * instance can send one. With neither, it says how to get a link from a device that is signed in.
 *
 * A sign-in at a provider that failed comes back here with `?error=` and, from better-auth, `?error_description=`.
 *
 * @returns The page.
 */
export function LoginPage() {
  const navigate = useNavigate();
  const [sentTo, setSentTo] = useState<string | null>(null);
  const [hasClaimed, setHasClaimed] = useState(false);
  const result = useQuery(SignInOptions);
  const options = result.data?.authConfig;
  const providers = options?.ssoProviders ?? [];
  // A failed sign-in does not say which provider it was; with one, it can only have been that one.
  const [onlyProvider] = providers.length === 1 ? providers : [];
  const [params] = useSearchParams();
  const ssoError = params.get('error');
  const ssoErrorDescription = params.get('error_description');
  const goOn = () => navigate(ROUTES.documents, { replace: true });

  if (hasClaimed) {
    return <AfterSetup canEmail={options?.magicLink === true} onDone={goOn} />;
  }

  if (getToken()) {
    return <Navigate to={ROUTES.documents} replace />;
  }

  if (sentTo !== null) {
    return (
      <CenteredCardLayout
        level={1}
        iconSlot={<FileText />}
        title={`Sign in to ${APP_NAME}`}
        description={`We sent a sign-in link to ${sentTo}.`}
        contentSlot={<p className="text-foreground/60 text-sm">Open the link in that email to finish signing in.</p>}
        footerSlot={<ThemePicker variant="compact" />}
        footerActionsSlot={<Button variant="outline" content="Use a different email" onClick={() => setSentTo(null)} />}
      />
    );
  }

  const failure =
    ssoError === SSO_OFF ? (
      <Alert
        variant="warning"
        title="That sign-in button is gone"
        description="This instance no longer signs in through that provider."
      />
    ) : ssoError ? (
      <Alert
        variant="destructive"
        title={onlyProvider ? `Signing in with ${onlyProvider.name} didn't work` : "Signing in didn't work"}
        description={
          ssoErrorDescription ?? `The provider answered ${ssoError}. Try again, or ask whoever runs this instance.`
        }
      />
    ) : null;

  if (options?.setup) {
    return (
      <SetupInstance
        setup={options.setup}
        providers={providers}
        noticeSlot={failure}
        onClaimed={() => setHasClaimed(true)}
      />
    );
  }

  const canEmail = options?.magicLink === true;
  const hasWayIn = canEmail || providers.length > 0;

  return (
    <CenteredCardLayout
      level={1}
      iconSlot={<FileText />}
      title={`Sign in to ${APP_NAME}`}
      contentSlot={
        options ? (
          <div className="flex flex-col gap-4">
            {failure}
            {providers.map((provider) => (
              // A plain link, not the router's: the server sends the browser on to the provider.
              <Button
                key={provider.providerId}
                content={`Sign in with ${provider.name}`}
                linkSlot={<a href={provider.signInPath} />}
              />
            ))}
            {canEmail && providers.length > 0 ? (
              <p className="text-center text-foreground/60 text-sm">or get a sign-in link by email</p>
            ) : null}
            {canEmail ? <EmailLinkForm onSent={setSentTo} /> : null}
            {hasWayIn ? null : (
              <Alert variant="info" iconSlot={<Info />} title="Sign in from another device" description={NO_WAY_IN} />
            )}
          </div>
        ) : (
          <LoadState compact query={queryLike(result)} what="how to sign in" count={0} />
        )
      }
      footerSlot={<ThemePicker variant="compact" />}
    />
  );
}
