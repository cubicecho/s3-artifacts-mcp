import type { Meta, StoryObj } from '@storybook/react-vite';
import { GraphQLError } from 'graphql';
import { Route, Routes } from 'react-router';
import { expect, fn, userEvent, waitFor, type within } from 'storybook/test';
import {
  FULL,
  HEAUTOU,
  KEYCLOAK,
  SETUP_CODE,
  SsoCaller,
  type SsoProviderFixture,
  ssoServer,
} from '@/components/domain/sso-fixtures';
import { clearToken, getToken } from '@/lib/auth';
import { ROUTES } from '@/lib/routes';
import { LoginPage } from './login';

/**
 * The sign-in page, with no OIDC provider, one or several, and setting up a new instance with a code, with open
 * setup, and after that has closed. `authConfig` and `ssoSetup` are answered by a mock server built from the real
 * SDL, so a renamed field on `SsoProvider` fails here.
 */

/** A server whose instance has an owner, with these providers. */
function resolvers(providers: readonly SsoProviderFixture[] = []) {
  return ssoServer(providers, { caller: SsoCaller.Stranger });
}

/** A brand-new instance: no owner, and set up with the operator's code. */
function newInstance(providers: readonly SsoProviderFixture[] = []) {
  return ssoServer(providers, { caller: SsoCaller.NewInstance });
}

/** Fills in the setup form, as its owner would. */
async function fillSetup(canvas: ReturnType<typeof within>, { code = SETUP_CODE, again = EMAIL } = {}) {
  const codeField = canvas.queryByRole('textbox', { name: /setup code/i });
  if (codeField) {
    await userEvent.type(codeField, code);
  }
  await userEvent.type(await canvas.findByRole('textbox', { name: /^email\b(?! again)/i }), EMAIL);
  await userEvent.type(canvas.getByRole('textbox', { name: /email again/i }), again);
  await userEvent.click(canvas.getByRole('button', { name: 'Set up' }));
}

const HEAUTOU_PATH = '/api/auth/oidc-pairing/sign-in/heautou';

const EMAIL = 'archivist@example.com';

const signInRequests = fn();

/** A server whose `requestSignIn` answers with `answer`, recording each address it was asked for. */
function signIn(answer: () => unknown) {
  return {
    Query: resolvers().Query,
    Mutation: {
      requestSignIn: (_parent: unknown, args: { email: string }) => {
        signInRequests(args.email);
        return answer();
      },
    },
  };
}

/** The page, and the documents page it sends a signed-in reader on to. */
function Framed() {
  return (
    <Routes>
      <Route path={ROUTES.login} element={<LoginPage />} />
      <Route path={ROUTES.documents} element={<h1>The documents</h1>} />
    </Routes>
  );
}

/** Types the address and asks for a link, as a reader would. */
async function requestLink(canvas: ReturnType<typeof within>, email = EMAIL) {
  await userEvent.type(await canvas.findByRole('textbox', { name: /email/i }), email);
  await userEvent.click(canvas.getByRole('button', { name: 'Send sign-in link' }));
}

const meta = {
  title: 'Routes/Login',
  component: LoginPage,
  render: () => <Framed />,
  parameters: {
    layout: 'fullscreen',
    router: { initialEntries: [ROUTES.login] },
    apolloClient: { resolvers: resolvers() },
  },
  beforeEach: () => {
    signInRequests.mockClear();
    // A token left by another story would send this page straight on to the documents.
    clearToken();
    return () => clearToken();
  },
} satisfies Meta<typeof LoginPage>;

export default meta;
type Story = StoryObj<typeof meta>;

/** No provider: email is the only way in, and nothing mentions another. */
export const EmailOnly: Story = {
  play: async ({ canvas }) => {
    await expect(await canvas.findByRole('textbox', { name: /email/i })).toBeInTheDocument();
    await expect(canvas.queryByText(/Sign in with/)).toBeNull();
  },
};

/** A provider: its button comes first, and it is a plain link to the server's start route. */
export const WithProvider: Story = {
  parameters: { apolloClient: { resolvers: resolvers([HEAUTOU]) } },
  play: async ({ canvas }) => {
    const button = await canvas.findByRole('link', { name: 'Sign in with heautou' });
    await expect(button).toHaveAttribute('href', HEAUTOU_PATH);
    await expect(canvas.getByRole('textbox', { name: /email/i })).toBeInTheDocument();
  },
};

/** Several providers: a button each, in the order the server lists them, then the emailed link. */
export const WithSeveralProviders: Story = {
  parameters: { apolloClient: { resolvers: resolvers([HEAUTOU, KEYCLOAK]) } },
  play: async ({ canvas }) => {
    await expect(await canvas.findByRole('link', { name: 'Sign in with heautou' })).toHaveAttribute(
      'href',
      HEAUTOU_PATH,
    );
    await expect(canvas.getByRole('link', { name: 'Sign in with keycloak' })).toHaveAttribute(
      'href',
      '/api/auth/oidc-pairing/sign-in/keycloak',
    );
    await expect(canvas.getByText('or get a sign-in link by email')).toBeInTheDocument();
  },
};

/** With several providers, a failed sign-in cannot say which one it was, so it names none. */
export const OneOfSeveralFailed: Story = {
  parameters: {
    router: { initialEntries: [`${ROUTES.login}?error=access_denied`] },
    apolloClient: { resolvers: resolvers([HEAUTOU, KEYCLOAK]) },
  },
  play: async ({ canvas }) => {
    await expect(await canvas.findByText("Signing in didn't work")).toBeInTheDocument();
  },
};

/** A sign-in at the provider that failed comes back with `?error=`, and the page says so. */
export const ProviderFailed: Story = {
  parameters: {
    router: { initialEntries: [`${ROUTES.login}?error=access_denied`] },
    apolloClient: { resolvers: resolvers([HEAUTOU]) },
  },
  play: async ({ canvas }) => {
    await expect(await canvas.findByText("Signing in with heautou didn't work")).toBeInTheDocument();
    await expect(canvas.getByText(/access_denied/)).toBeInTheDocument();
  },
};

/** The provider's button was followed after it was disconnected: the page says what to do instead. */
export const ProviderGone: Story = {
  parameters: { router: { initialEntries: [`${ROUTES.login}?error=sso_off`] } },
  play: async ({ canvas }) => {
    await expect(await canvas.findByText('That sign-in button is gone')).toBeInTheDocument();
    await expect(canvas.queryByText(/The provider answered/)).toBeNull();
  },
};

/** No email and no provider: the page says how to get a link, and shows no form that could not work. */
export const NoWayIn: Story = {
  parameters: { apolloClient: { resolvers: ssoServer([], { caller: SsoCaller.Stranger, canEmail: false }) } },
  play: async ({ canvas }) => {
    await expect(await canvas.findByText('Sign in from another device')).toBeInTheDocument();
    await expect(canvas.getByText(/recover\.ts/)).toBeInTheDocument();
    await expect(canvas.queryByRole('textbox')).toBeNull();
  },
};

/** A provider on an instance that cannot email: its button is the only way in. */
export const ProviderOnly: Story = {
  parameters: { apolloClient: { resolvers: ssoServer([HEAUTOU], { caller: SsoCaller.Stranger, canEmail: false }) } },
  play: async ({ canvas }) => {
    await expect(await canvas.findByRole('link', { name: 'Sign in with heautou' })).toBeInTheDocument();
    await expect(canvas.queryByText('or get a sign-in link by email')).toBeNull();
    await expect(canvas.queryByRole('textbox')).toBeNull();
  },
};

/** The server did not say how to sign in: the page says it could not ask, and shows no form. */
export const OptionsFailed: Story = {
  parameters: {
    apolloClient: {
      resolvers: {
        Query: {
          authConfig: () => {
            throw new Error('The server is restarting');
          },
        },
      },
    },
  },
  play: async ({ canvas }) => {
    await expect(await canvas.findByText(/The server is restarting/)).toBeInTheDocument();
    await expect(canvas.queryByRole('textbox')).toBeNull();
    await expect(canvas.queryByText('Sign in from another device')).toBeNull();
  },
};

/**
 * Someone else already owns the instance, and this address is not theirs. The server refuses with
 * FORBIDDEN, and the page says what that means rather than that the link could not be sent.
 */
export const AlreadyOwned: Story = {
  parameters: {
    apolloClient: {
      resolvers: signIn(() => {
        throw new GraphQLError('This instance already has an owner.', { extensions: { code: 'FORBIDDEN' } });
      }),
    },
  },
  play: async ({ canvas }) => {
    await requestLink(canvas);
    const alert = await canvas.findByRole('alert');
    await expect(alert).toHaveTextContent("You can't sign in to this instance");
    await expect(alert).toHaveTextContent('This instance already has an owner.');
    await expect(alert).not.toHaveTextContent('Could not send the sign-in link');
  },
};

/** The same refusal through the provider: better-auth sends its message back as `?error_description=`. */
export const ProviderRefusedOwner: Story = {
  parameters: {
    router: {
      initialEntries: [
        `${ROUTES.login}?${new URLSearchParams({
          error: 'THIS_INSTANCE_ALREADY_HAS_AN_OWNER',
          error_description: 'This instance already has an owner.',
        })}`,
      ],
    },
    apolloClient: { resolvers: resolvers([HEAUTOU]) },
  },
  play: async ({ canvas }) => {
    await expect(await canvas.findByText("Signing in with heautou didn't work")).toBeInTheDocument();
    await expect(canvas.getByText('This instance already has an owner.')).toBeInTheDocument();
    await expect(canvas.queryByText(/The provider answered/)).toBeNull();
  },
};

/** A new instance: the code, the address twice, then a provider is offered and can be skipped. */
export const SetUp: Story = {
  parameters: { apolloClient: { resolvers: newInstance() } },
  play: async ({ canvas }) => {
    await expect(await canvas.findByRole('heading', { level: 1, name: /^Set up/ })).toBeInTheDocument();
    await expect(canvas.getByText('The SETUP_CODE this server was started with.')).toBeInTheDocument();
    await fillSetup(canvas);
    await expect(await canvas.findByRole('heading', { level: 1, name: 'You own this instance' })).toBeInTheDocument();
    await expect(getToken()).toBe('a-new-session');
    await expect(canvas.queryByRole('textbox', { name: /setup code/i })).toBeNull();
    await userEvent.click(canvas.getByRole('button', { name: 'Skip for now' }));
    await expect(await canvas.findByRole('heading', { level: 1, name: 'The documents' })).toBeInTheDocument();
  },
};

/** Pairing a provider right after: straight on to the documents. */
export const SetUpThenPair: Story = {
  parameters: { apolloClient: { resolvers: ssoServer([], { caller: SsoCaller.NewInstance, canEmail: false }) } },
  play: async ({ canvas }) => {
    await canvas.findByRole('heading', { level: 1, name: /^Set up/ });
    await fillSetup(canvas);
    // With no email, skipping says how to get back in.
    await expect(await canvas.findByText(/recover\.ts/)).toBeInTheDocument();
    await userEvent.type(
      canvas.getByRole('textbox', { name: /setup url/i }),
      'https://id.example.com/oidc#setup=abc&name=heautou',
    );
    await userEvent.click(canvas.getByRole('button', { name: 'Connect' }));
    await expect(await canvas.findByRole('heading', { level: 1, name: 'The documents' })).toBeInTheDocument();
  },
};

/** The code the server made up: the field says it is in the log. */
export const CodeInTheLog: Story = {
  parameters: { apolloClient: { resolvers: ssoServer([], { caller: SsoCaller.NewWithLoggedCode }) } },
  play: async ({ canvas }) => {
    await expect(await canvas.findByText(/docker logs/)).toBeInTheDocument();
  },
};

/** A wrong code: the server's words are shown, nobody is signed in, and the form stays filled in. */
export const WrongCode: Story = {
  parameters: { apolloClient: { resolvers: newInstance() } },
  play: async ({ canvas }) => {
    await canvas.findByRole('textbox', { name: /setup code/i });
    await fillSetup(canvas, { code: 'a-wrong-code' });
    await expect(await canvas.findByRole('alert')).toHaveTextContent('That is not the setup code.');
    await expect(getToken()).toBeNull();
    await expect(canvas.getByRole('textbox', { name: /email again/i })).toHaveValue(EMAIL);
  },
};

/** The two addresses differ: said at the field, and nothing is asked of the server. */
export const AddressesDiffer: Story = {
  parameters: { apolloClient: { resolvers: newInstance() } },
  play: async ({ canvas }) => {
    await canvas.findByRole('textbox', { name: /setup code/i });
    await fillSetup(canvas, { again: 'archivst@example.com' });
    await expect(await canvas.findByText('The two addresses differ')).toBeInTheDocument();
    await expect(getToken()).toBeNull();
  },
};

/** Open setup: no code, and a warning that anyone who can reach the page can do it. */
export const OpenSetup: Story = {
  parameters: { apolloClient: { resolvers: ssoServer([], { caller: SsoCaller.OpenSetup }) } },
  play: async ({ canvas }) => {
    await expect(await canvas.findByText('Anyone who can reach this page can set it up')).toBeInTheDocument();
    await expect(canvas.queryByRole('textbox', { name: /setup code/i })).toBeNull();
    await fillSetup(canvas);
    await expect(await canvas.findByRole('heading', { level: 1, name: 'You own this instance' })).toBeInTheDocument();
  },
};

/** Open setup whose time is up: no form, and the page says how to open it again. */
export const SetupClosed: Story = {
  parameters: { apolloClient: { resolvers: ssoServer([], { caller: SsoCaller.SetupClosed }) } },
  play: async ({ canvas }) => {
    await expect(await canvas.findByText('Setup has closed')).toBeInTheDocument();
    await expect(canvas.getByText(/Restart the server/)).toBeInTheDocument();
    await expect(canvas.queryByRole('textbox')).toBeNull();
  },
};

/** With a provider: paired with the code, and its button is on the first tab after. */
export const SetUpWithAProvider: Story = {
  parameters: { apolloClient: { resolvers: newInstance() } },
  play: async ({ canvas }) => {
    await userEvent.click(await canvas.findByRole('tab', { name: 'With a provider' }));
    await userEvent.type(await canvas.findByRole('textbox', { name: /setup code/i }), SETUP_CODE);
    await userEvent.type(
      canvas.getByRole('textbox', { name: /setup url/i }),
      'https://id.example.com/oidc#setup=abc&name=heautou',
    );
    await userEvent.click(canvas.getByRole('button', { name: 'Connect' }));
    await expect(await canvas.findByText('Paired with heautou')).toBeInTheDocument();
    await expect(await canvas.findByRole('link', { name: 'Sign in with heautou' })).toHaveAttribute(
      'href',
      HEAUTOU_PATH,
    );
  },
};

/** A new instance with as many providers as it can have: nothing more to pair, so no tabs. */
export const SetUpAtTheLimit: Story = {
  parameters: { apolloClient: { resolvers: newInstance(FULL) } },
  play: async ({ canvas }) => {
    await expect(await canvas.findByRole('link', { name: 'Sign in with provider-1' })).toBeInTheDocument();
    await waitFor(() => expect(canvas.queryByRole('tab', { name: 'With a provider' })).toBeNull());
  },
};

/** An address the browser can tell is not one: the form stays, and nothing is asked of the server. */
export const InvalidAddress: Story = {
  parameters: { apolloClient: { resolvers: signIn(() => true) } },
  play: async ({ canvas }) => {
    await requestLink(canvas, 'not-an-address');
    await expect(canvas.getByRole('textbox', { name: /email/i })).toBeInvalid();
    await expect(signInRequests).not.toHaveBeenCalled();
    await expect(canvas.queryByText(/We sent a sign-in link/)).not.toBeInTheDocument();
  },
};

/** The link is on its way: the page says where, and offers to start again with another address. */
export const LinkSent: Story = {
  parameters: { apolloClient: { resolvers: signIn(() => true) } },
  play: async ({ canvas }) => {
    await requestLink(canvas);
    await expect(await canvas.findByText(`We sent a sign-in link to ${EMAIL}.`)).toBeInTheDocument();
    await expect(canvas.getByText('Open the link in that email to finish signing in.')).toBeInTheDocument();
    await userEvent.click(canvas.getByRole('button', { name: 'Use a different email' }));
    await expect(await canvas.findByRole('textbox', { name: /email/i })).toBeInTheDocument();
    await expect(signInRequests).toHaveBeenCalledOnce();
    await expect(signInRequests).toHaveBeenCalledWith(EMAIL);
  },
};

/** Too many requests for one address or from one network: the server's reason is on the page. */
export const RateLimited: Story = {
  parameters: {
    apolloClient: {
      resolvers: signIn(() => {
        throw new GraphQLError('Too many sign-in attempts. Try again in a minute.', {
          extensions: { code: 'TOO_MANY_REQUESTS' },
        });
      }),
    },
  },
  play: async ({ canvas }) => {
    await requestLink(canvas);
    const alert = await canvas.findByRole('alert');
    await expect(alert).toHaveTextContent('Could not send the sign-in link');
    await expect(alert).toHaveTextContent('Too many sign-in attempts. Try again in a minute.');
    // Still the form, so the reader can try again once the limit has passed.
    await expect(canvas.getByRole('textbox', { name: /email/i })).toHaveValue(EMAIL);
  },
};

/** A request that fails for any other reason says so too, rather than claiming a link was sent. */
export const RequestFails: Story = {
  parameters: {
    apolloClient: {
      resolvers: signIn(() => {
        throw new Error('The server is restarting');
      }),
    },
  },
  play: async ({ canvas }) => {
    await requestLink(canvas);
    const alert = await canvas.findByRole('alert');
    await expect(alert).toHaveTextContent('The server is restarting');
    await expect(canvas.queryByText(/We sent a sign-in link/)).not.toBeInTheDocument();
  },
};
