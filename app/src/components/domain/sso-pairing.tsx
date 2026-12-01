import { useMutation, useQuery } from '@apollo/client/react';
import { useState } from 'react';
import { graphql } from '@/__generated__';
import { type SsoSetupQuery as SsoSetupData, SsoSource } from '@/__generated__/graphql';
import { InputField, useAppForm } from '@/components/app-form';
import { CardLayout } from '@/components/card-layout';
import { ConfirmButton } from '@/components/confirm-button';
import { EmptyState } from '@/components/empty-state';
import { List } from '@/components/list';
import { ListItem } from '@/components/list-item';
import { LoadState } from '@/components/load-state';
import { Alert } from '@/components/ui/alert';
import { FormElement } from '@/components/ui/form-element';
import { APP_NAME } from '@/consts';
import { describeError } from '@/lib/error-message';
import { queryLike } from '@/lib/query';

// Pairing the instance with OIDC providers (heautou, or any that supports
// Dynamic Client Registration) by pasting the setup URL each gives you. The
// login page's buttons are `authConfig.ssoProviders`, so both queries are asked
// again after a change: the answers have no id to update in place.

export const SsoSetupQuery = graphql(`
  query SsoSetup {
    ssoSetup {
      canPair
      maxProviders
      providers {
        providerId
        name
        source
        issuer
        redirectUri
      }
    }
  }
`);

const PairSso = graphql(`
  mutation PairSso($setupUrl: String!, $setupCode: String) {
    pairSso(setupUrl: $setupUrl, setupCode: $setupCode) {
      canPair
      providers {
        providerId
        name
      }
    }
  }
`);

const UnpairSso = graphql(`
  mutation UnpairSso($providerId: String!) {
    unpairSso(providerId: $providerId) {
      canPair
    }
  }
`);

const REFETCH = { refetchQueries: ['SsoSetup', 'SignInOptions'], awaitRefetchQueries: true };

/** What `ssoSetup` answers. */
export type SsoSetup = SsoSetupData['ssoSetup'];

/**
 * Whether another provider can be paired beside the ones there are.
 *
 * @param setup - What `ssoSetup` answered.
 * @returns True while fewer than `maxProviders` are paired. The environment's provider is not counted.
 */
export function hasRoomForProvider(setup: SsoSetup): boolean {
  const paired = setup.providers.filter((provider) => provider.source === SsoSource.Paired);
  return paired.length < setup.maxProviders;
}

/** What the paste field says to whoever is about to add a provider. */
const PAIRING_HINT = `Your provider's admin makes this for ${APP_NAME}. It works once, and only for a short while. Anyone the provider vouches for can sign in as their address here.`;

/**
 * The paste-and-connect form. The server decides who may pair; this only asks.
 *
 * @param codeHint - Where the setup code is, on an instance that needs one to pair. Left out, none is asked for.
 * @param onPaired - Called with the new provider's name once it is paired.
 */
export function PairSsoForm({
  codeHint,
  onPaired,
}: {
  codeHint?: string | undefined;
  onPaired?: ((name: string) => void) | undefined;
}) {
  const [pairSso] = useMutation(PairSso, REFETCH);
  const known = useQuery(SsoSetupQuery).data?.ssoSetup.providers ?? [];
  const [error, setError] = useState<string | null>(null);

  const form = useAppForm({
    defaultValues: { setupCode: '', setupUrl: '' },
    onSubmit: async ({ value, formApi }) => {
      setError(null);
      try {
        const setupCode = codeHint === undefined ? null : value.setupCode.trim();
        const { data } = await pairSso({ variables: { setupUrl: value.setupUrl.trim(), setupCode } });
        formApi.reset();
        const knownIds = new Set(known.map((provider) => provider.providerId));
        const added = data?.pairSso.providers.find((provider) => knownIds.has(provider.providerId) === false);
        onPaired?.(added?.name ?? 'SSO');
      } catch (cause) {
        setError(describeError(cause));
      }
    },
  });

  return (
    <form.AppForm>
      <FormElement onSubmit={() => form.handleSubmit()} className="gap-4">
        {error ? <Alert variant="destructive" title="Could not pair" description={error} /> : null}
        {codeHint === undefined ? null : (
          <InputField
            form={form}
            name="setupCode"
            label="Setup code"
            description={codeHint}
            autoComplete="off"
            required
            validators={{ onSubmit: ({ value }) => (value.trim() ? undefined : 'Enter the setup code') }}
          />
        )}
        <InputField
          form={form}
          name="setupUrl"
          label="Setup URL"
          type="url"
          placeholder="https://id.example.com/oidc#setup=…"
          description={PAIRING_HINT}
          autoComplete="off"
          required
          validators={{ onSubmit: ({ value }) => (value.trim() ? undefined : 'Paste the setup URL') }}
        />
        <form.SubmitButton createLabel="Connect" loadingLabel="Connecting…" />
      </FormElement>
    </form.AppForm>
  );
}

/**
 * Says where a provider came from and what it signs in through.
 *
 * @param provider - One of `ssoSetup`'s providers.
 * @returns The row's description.
 */
function providerDetails(provider: SsoSetup['providers'][number]): string {
  const where = provider.issuer ?? 'An OpenID Connect provider';
  return provider.source === SsoSource.Env ? `${where}. Set in the server's environment.` : `${where}.`;
}

/**
 * Settings' sign-in card: the providers the login page offers, an unpair for each, and a paste
 * field to add another. Only the owner reaches Settings, so only the owner sees it.
 */
export function SsoSettings() {
  const result = useQuery(SsoSetupQuery);
  const [unpairSso] = useMutation(UnpairSso, REFETCH);
  const [unpairing, setUnpairing] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const setup = result.data?.ssoSetup;
  const providers = setup?.providers ?? [];

  async function unpair(providerId: string) {
    setError(null);
    setUnpairing(providerId);
    try {
      await unpairSso({ variables: { providerId } });
    } catch (cause) {
      setError(describeError(cause));
    } finally {
      setUnpairing(null);
    }
  }

  const hasRoom = setup ? hasRoomForProvider(setup) : false;
  const canAdd = setup?.canPair === true && hasRoom;

  return (
    <CardLayout
      level={2}
      title="Sign-in"
      description="Each OpenID Connect provider paired here adds a button for it on the login page."
      contentClassName="gap-4"
      contentSlot={
        <>
          {error ? <Alert variant="destructive" title="Could not unpair" description={error} /> : null}
          {providers.length === 0 ? (
            <LoadState
              compact
              query={queryLike(result)}
              what="the sign-in providers"
              count={providers.length}
              emptySlot={<EmptyState compact title="No providers yet. Paste a setup URL to pair one." />}
            />
          ) : (
            <List
              label="Sign-in providers"
              contentSlot={providers.map((provider) => (
                <ListItem
                  key={provider.providerId}
                  title={`Sign in with ${provider.name}`}
                  description={providerDetails(provider)}
                  actionSlot={
                    provider.source === SsoSource.Paired && setup?.canPair ? (
                      <ConfirmButton
                        size="sm"
                        variant="destructive-outline"
                        content="Unpair"
                        loading={unpairing === provider.providerId}
                        title={`Unpair ${provider.name}?`}
                        description={`Its button leaves the login page and ${APP_NAME}'s client is deleted at the provider. Your account stays. Make sure you can still sign in another way: another provider, an emailed link, or a device that is signed in.`}
                        confirmLabel="Unpair"
                        onConfirm={() => void unpair(provider.providerId)}
                      />
                    ) : undefined
                  }
                />
              ))}
            />
          )}
          {canAdd ? <PairSsoForm /> : null}
          {setup?.canPair && hasRoom === false ? (
            <Alert
              variant="info"
              title={`${setup.maxProviders} providers are paired`}
              description="That is as many as an instance can have. Unpair one to add another."
            />
          ) : null}
        </>
      }
    />
  );
}
