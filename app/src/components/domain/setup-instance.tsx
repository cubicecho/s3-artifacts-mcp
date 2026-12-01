import { useMutation, useQuery } from '@apollo/client/react';
import { type ReactNode, useState } from 'react';
import { graphql } from '@/__generated__';
import { InputField, useAppForm } from '@/components/app-form';
import { CenteredCardLayout } from '@/components/centered-card-layout';
import { hasRoomForProvider, PairSsoForm, SsoSetupQuery } from '@/components/domain/sso-pairing';
import { Alert } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { FormElement } from '@/components/ui/form-element';
import { FileText, Info } from '@/components/ui/icons';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { ThemePicker } from '@/components/ui/theme-picker';
import { APP_NAME } from '@/consts';
import { setToken } from '@/lib/auth';
import { describeError } from '@/lib/error-message';
import { formatDateTime } from '@/lib/format';

const SetUp = graphql(`
  mutation SetUp($email: String!, $code: String) {
    setUp(email: $email, code: $code) {
      token
    }
  }
`);

/** How the server says an instance with no owner is set up. */
export interface InstanceSetup {
  needsCode: boolean;
  codeIsInLog: boolean;
  endsAt: string | null;
}

/** A provider the setup page can already sign in with, because it was paired before there was an owner. */
interface Provider {
  providerId: string;
  name: string;
  signInPath: string;
}

type Way = 'email' | 'provider';

/**
 * Where the setup code is.
 *
 * @param setup - How the instance is set up.
 * @returns What the code field says under itself.
 */
export function setupCodeHint({ codeIsInLog }: Pick<InstanceSetup, 'codeIsInLog'>): string {
  return codeIsInLog
    ? "It is in the server's log, on the line that starts [setup]. With Docker: docker logs <container>."
    : 'The SETUP_CODE this server was started with.';
}

/**
 * The form that makes the owner. The address is asked for twice, because nothing checks it.
 *
 * @param setup - How the instance is set up.
 * @param onClaimed - Called once the visitor owns the instance and is signed in.
 */
function ClaimForm({ setup, onClaimed }: { setup: InstanceSetup; onClaimed: () => void }) {
  const [setUp] = useMutation(SetUp);
  const [refusal, setRefusal] = useState<string | null>(null);
  const form = useAppForm({
    defaultValues: { code: '', email: '', again: '' },
    onSubmit: async ({ value }) => {
      setRefusal(null);
      try {
        const code = setup.needsCode ? value.code.trim() : null;
        const { data } = await setUp({ variables: { email: value.email.trim(), code } });
        if (data) {
          setToken(data.setUp.token);
          onClaimed();
        }
      } catch (cause) {
        setRefusal(describeError(cause));
      }
    },
  });

  return (
    <form.AppForm>
      <FormElement onSubmit={() => form.handleSubmit()} className="gap-4">
        {refusal ? <Alert variant="destructive" title="Could not set it up" description={refusal} /> : null}
        {setup.needsCode ? (
          <InputField
            form={form}
            name="code"
            label="Setup code"
            description={setupCodeHint(setup)}
            autoComplete="off"
            required
            validators={{ onSubmit: ({ value }) => (value.trim() ? undefined : 'Enter the setup code') }}
          />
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
        <InputField
          form={form}
          name="again"
          label="Email again"
          type="email"
          autoComplete="off"
          description="Nothing checks the address now, so make sure it is yours."
          required
          validators={{
            onSubmit: ({ value, fieldApi }) => {
              const typed = fieldApi.form.getFieldValue('email').trim().toLowerCase();
              return value.trim().toLowerCase() === typed ? undefined : 'The two addresses differ';
            },
          }}
        />
        <form.SubmitButton createLabel="Set up" loadingLabel="Setting up…" />
      </FormElement>
    </form.AppForm>
  );
}

/**
 * The page of an instance nobody owns: make its owner with an address, or pair an OpenID Connect provider and sign in
 * with it. Both need the setup code, unless the operator opened setup.
 *
 * @param setup - How the instance is set up.
 * @param providers - The providers paired so far.
 * @param noticeSlot - What a failed sign-in at a provider says.
 * @param onClaimed - Called once the visitor owns the instance and is signed in.
 */
export function SetupInstance({
  setup,
  providers,
  noticeSlot,
  onClaimed,
}: {
  setup: InstanceSetup;
  providers: readonly Provider[];
  noticeSlot?: ReactNode;
  onClaimed: () => void;
}) {
  const [way, setWay] = useState<Way>('email');
  const [paired, setPaired] = useState<string | null>(null);
  const sso = useQuery(SsoSetupQuery).data?.ssoSetup;
  const hasRoom = sso === undefined || hasRoomForProvider(sso);
  const hasClosed = setup.endsAt !== null && new Date(setup.endsAt).getTime() <= Date.now();

  const providerButtons = providers.map((provider) => (
    // A plain link, not the router's: the server sends the browser on to the provider.
    <Button
      key={provider.providerId}
      content={`Sign in with ${provider.name}`}
      linkSlot={<a href={provider.signInPath} />}
    />
  ));

  const claim = (
    <div className="flex flex-col gap-4">
      {paired ? (
        <Alert
          variant="info"
          iconSlot={<Info />}
          title={`Paired with ${paired}`}
          description="Sign in with it to own this instance, or set it up with an address below."
        />
      ) : null}
      {providerButtons}
      <ClaimForm setup={setup} onClaimed={onClaimed} />
    </div>
  );

  return (
    <CenteredCardLayout
      level={1}
      iconSlot={<FileText />}
      title={`Set up ${APP_NAME}`}
      description="This instance has no owner yet. Whoever sets it up owns it, and every other address is refused after that."
      contentSlot={
        <div className="flex flex-col gap-4">
          {noticeSlot}
          {hasClosed ? (
            <>
              <Alert
                variant="warning"
                title="Setup has closed"
                description="It is open only in the first minutes after the server starts. Restart the server, then reload this page."
              />
              {providerButtons}
            </>
          ) : (
            <>
              {setup.endsAt ? (
                <Alert
                  variant="warning"
                  title="Anyone who can reach this page can set it up"
                  description={`Until ${formatDateTime(setup.endsAt)}, because OPEN_SETUP is on.`}
                />
              ) : null}
              {hasRoom ? (
                <Tabs value={way} onValueChange={(next) => setWay(next as Way)} className="flex flex-col gap-4">
                  <TabsList aria-label="How to set it up" className="self-center">
                    <TabsTrigger value="email">With an email</TabsTrigger>
                    <TabsTrigger value="provider">With a provider</TabsTrigger>
                  </TabsList>
                  <TabsContent value="email">{claim}</TabsContent>
                  <TabsContent value="provider" className="flex flex-col gap-4">
                    <p className="text-foreground/60 text-sm">
                      Pair {APP_NAME} with an OpenID Connect provider, such as heautou, then sign in with it. Paste the
                      setup URL its admin made for {APP_NAME}.
                    </p>
                    <PairSsoForm
                      codeHint={setup.needsCode ? setupCodeHint(setup) : undefined}
                      onPaired={(name) => {
                        setPaired(name);
                        setWay('email');
                      }}
                    />
                  </TabsContent>
                </Tabs>
              ) : (
                claim
              )}
            </>
          )}
        </div>
      }
      footerSlot={<ThemePicker variant="compact" />}
    />
  );
}

/**
 * Shown to the new owner: pair a provider now, or go on knowing how to get back in.
 *
 * @param canEmail - Whether the instance can email sign-in links.
 * @param onDone - Called to go on to the app.
 */
export function AfterSetup({ canEmail, onDone }: { canEmail: boolean; onDone: () => void }) {
  return (
    <CenteredCardLayout
      level={1}
      iconSlot={<FileText />}
      title="You own this instance"
      description="Pair a sign-in provider now, or do it later in Settings, under Auth."
      contentSlot={
        <div className="flex flex-col gap-4">
          <PairSsoForm onPaired={onDone} />
          <Alert
            variant="info"
            iconSlot={<Info />}
            title="If you skip this"
            description={
              canEmail
                ? 'You can sign in again with an emailed link, or from this device with a link from Settings.'
                : 'This browser stays signed in. Sign in elsewhere with a link made in Settings, under Auth. If you lose every session, whoever runs the server can make a link with: node server/src/recover.ts'
            }
          />
        </div>
      }
      footerActionsSlot={<Button variant="outline" content="Skip for now" onClick={onDone} />}
    />
  );
}
