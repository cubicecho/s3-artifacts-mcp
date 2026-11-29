import type { Meta, StoryObj } from '@storybook/react-vite';
import { GraphQLError } from 'graphql';
import { Route, Routes } from 'react-router';
import { expect, fn, userEvent, type within } from 'storybook/test';
import {
  FULL,
  HEAUTOU,
  KEYCLOAK,
  SsoCaller,
  type SsoProviderFixture,
  ssoServer,
} from '@/components/domain/sso-fixtures';
import { clearToken, getToken } from '@/lib/auth';
import { ROUTES } from '@/lib/routes';
import { LoginPage } from './login';

/**
 * The sign-in page, with no OIDC provider, one or several, and on a new instance inside and after
 * its setup window. `authConfig` and `ssoSetup` are answered by a mock server built from the real
 * SDL, so a renamed field on `SsoProvider` fails here.
 */

/** A server whose instance has an owner, with these providers. */
function resolvers(providers: readonly SsoProviderFixture[] = []) {
  return ssoServer(providers, { caller: SsoCaller.Stranger });
}

/** A brand-new instance: no owner, inside the setup window, so anyone may pair, and pairing works. */
function newInstance(providers: readonly SsoProviderFixture[] = []) {
  return ssoServer(providers, { caller: SsoCaller.NewInstance });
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

/** An instance that has its owner offers no setup tab, and no longer says the first account owns it. */
export const NoSetupOnceInUse: Story = {
  play: async ({ canvas }) => {
    await expect(await canvas.findByRole('textbox', { name: /email/i })).toBeInTheDocument();
    await expect(canvas.queryByRole('tab', { name: 'Set up sign-in' })).toBeNull();
    await expect(canvas.queryByText('This instance has no owner yet')).toBeNull();
  },
};

/** A new instance says, before anyone signs in, that whoever does first owns it. */
export const NoOwnerYet: Story = {
  parameters: { apolloClient: { resolvers: newInstance() } },
  play: async ({ canvas }) => {
    await expect(await canvas.findByText('This instance has no owner yet')).toBeInTheDocument();
    await expect(canvas.getByText(/The first account to sign in owns it/)).toBeInTheDocument();
  },
};

/**
 * Someone else already owns the instance, and this address is not theirs. On a trusted network the
 * server refuses at once, with FORBIDDEN, and the page says what that means rather than that the
 * link could not be sent.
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

/** A new instance: pair from the setup tab, and the provider's button is on the sign-in tab after. */
export const SetUpNewInstance: Story = {
  parameters: { apolloClient: { resolvers: newInstance() } },
  play: async ({ canvas }) => {
    await userEvent.click(await canvas.findByRole('tab', { name: 'Set up sign-in' }));
    await expect(await canvas.findByText(/This page can pair providers until/)).toBeInTheDocument();
    await userEvent.type(
      await canvas.findByRole('textbox', { name: /setup url/i }),
      'https://id.example.com/oidc#setup=abc&name=heautou',
    );
    await userEvent.click(canvas.getByRole('button', { name: 'Connect' }));
    await expect(await canvas.findByText('Paired with heautou')).toBeInTheDocument();
    await expect(await canvas.findByRole('link', { name: 'Sign in with heautou' })).toBeInTheDocument();
  },
};

/** A new instance with one provider already: another can still be paired beside it, from the same tab. */
export const SetUpAnotherProvider: Story = {
  parameters: { apolloClient: { resolvers: newInstance([HEAUTOU]) } },
  play: async ({ canvas }) => {
    await expect(await canvas.findByRole('link', { name: 'Sign in with heautou' })).toBeInTheDocument();
    await userEvent.click(canvas.getByRole('tab', { name: 'Set up sign-in' }));
    await userEvent.type(
      await canvas.findByRole('textbox', { name: /setup url/i }),
      'https://keycloak.example.com/oidc#setup=abc&name=keycloak',
    );
    await userEvent.click(canvas.getByRole('button', { name: 'Connect' }));
    await expect(await canvas.findByText('Paired with keycloak')).toBeInTheDocument();
    await expect(await canvas.findByRole('link', { name: 'Sign in with keycloak' })).toBeInTheDocument();
    await expect(canvas.getByRole('link', { name: 'Sign in with heautou' })).toBeInTheDocument();
  },
};

/** A new instance with as many providers as it can have: nothing more to set up, so no setup tab. */
export const SetUpAtTheLimit: Story = {
  parameters: { apolloClient: { resolvers: newInstance(FULL) } },
  play: async ({ canvas }) => {
    await expect(await canvas.findByRole('link', { name: 'Sign in with provider-1' })).toBeInTheDocument();
    await expect(canvas.queryByRole('tab', { name: 'Set up sign-in' })).toBeNull();
  },
};

/**
 * A new instance whose setup window has closed: no setup tab, and the page says how to open it
 * again (a restart) or where else to pair (Settings, after signing in by the logged link).
 */
export const SetupWindowClosed: Story = {
  parameters: { apolloClient: { resolvers: ssoServer([], { caller: SsoCaller.WindowClosed }) } },
  play: async ({ canvas }) => {
    await expect(await canvas.findByText('Sign-in can no longer be set up here')).toBeInTheDocument();
    await expect(canvas.getByText(/Restart the server to pair here again/)).toBeInTheDocument();
    await expect(canvas.getByText(/sign in by link \(it is in the server log\)/)).toBeInTheDocument();
    await expect(canvas.queryByRole('tab', { name: 'Set up sign-in' })).toBeNull();
    // Still the form: signing in by link is how the owner gets to Settings.
    await expect(canvas.getByRole('textbox', { name: /email/i })).toBeInTheDocument();
  },
};

/** An address the browser can tell is not one: the form stays, and nothing is asked of the server. */
export const InvalidAddress: Story = {
  parameters: { apolloClient: { resolvers: signIn(() => ({ sent: true, magicLink: null, session: null })) } },
  play: async ({ canvas }) => {
    await requestLink(canvas, 'not-an-address');
    await expect(canvas.getByRole('textbox', { name: /email/i })).toBeInvalid();
    await expect(signInRequests).not.toHaveBeenCalled();
    await expect(canvas.queryByText(/We sent a sign-in link/)).not.toBeInTheDocument();
  },
};

/** The link is on its way: the page says where, and offers to start again with another address. */
export const LinkSent: Story = {
  parameters: { apolloClient: { resolvers: signIn(() => ({ sent: true, magicLink: null, session: null })) } },
  play: async ({ canvas }) => {
    await requestLink(canvas);
    await expect(await canvas.findByText(`We sent a sign-in link to ${EMAIL}.`)).toBeInTheDocument();
    await expect(canvas.getByText('Open the link in that email to finish signing in.')).toBeInTheDocument();
    await expect(canvas.queryByRole('link', { name: 'Sign in now' })).not.toBeInTheDocument();
    await userEvent.click(canvas.getByRole('button', { name: 'Use a different email' }));
    await expect(await canvas.findByRole('textbox', { name: /email/i })).toBeInTheDocument();
    await expect(signInRequests).toHaveBeenCalledOnce();
    await expect(signInRequests).toHaveBeenCalledWith(EMAIL);
  },
};

/**
 * An instance that exposes its links hands this one back: followed on this origin, whatever
 * origin `APP_URL` gave it, so a development server sends the reader to Vite, not to itself.
 */
export const LinkShown: Story = {
  parameters: {
    apolloClient: {
      resolvers: signIn(() => ({
        sent: true,
        magicLink: 'http://localhost:3005/auth/verify?token=link-token',
        session: null,
      })),
    },
  },
  play: async ({ canvas }) => {
    await requestLink(canvas);
    const link = await canvas.findByRole('link', { name: 'Sign in now' });
    await expect(link).toHaveAttribute('href', `${ROUTES.verify}?token=link-token`);
    await expect(
      canvas.getByText('This instance exposes sign-in links, so you can skip the email.'),
    ).toBeInTheDocument();
  },
};

/** On a `SECURE_LOCAL_NET` instance the answer is a session: kept, and straight on to the documents. */
export const SignedInDirectly: Story = {
  parameters: {
    apolloClient: {
      resolvers: signIn(() => ({ sent: false, magicLink: null, session: { token: 'a-new-session' } })),
    },
  },
  play: async ({ canvas }) => {
    await requestLink(canvas);
    await expect(await canvas.findByRole('heading', { level: 1, name: 'The documents' })).toBeInTheDocument();
    await expect(getToken()).toBe('a-new-session');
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
