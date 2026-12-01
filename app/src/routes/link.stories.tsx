import type { Meta, StoryObj } from '@storybook/react-vite';
import { GraphQLError } from 'graphql';
import { Route, Routes, useLocation } from 'react-router';
import { expect, fn, waitFor } from 'storybook/test';
import { clearToken, getToken, setToken } from '@/lib/auth';
import { ROUTES } from '@/lib/routes';
import { LinkPage } from './link';

/**
 * Where a link for another device lands: it trades the token in the URL's fragment for a session, once, and takes it
 * out of the address. A link that is bad or spent says so and signs no one out.
 */

const LINK_TOKEN = 'link-token';
const SESSION = 'a-new-session';
const EXISTING = 'an-existing-session';

const spendCalls = fn();

/** The address bar, which the token must leave. */
function Address() {
  const { pathname, hash } = useLocation();
  return <p data-testid="address">{`${pathname}${hash}`}</p>;
}

function Framed() {
  return (
    <>
      <Address />
      <Routes>
        <Route path={ROUTES.link} element={<LinkPage />} />
        <Route path={ROUTES.documents} element={<h1>The documents</h1>} />
      </Routes>
    </>
  );
}

function resolvers(answer: () => unknown) {
  return {
    Mutation: {
      spendSignInLink: (_parent: unknown, args: { token: string }) => {
        spendCalls(args.token);
        return answer();
      },
    },
  };
}

const meta = {
  title: 'Routes/Link',
  component: LinkPage,
  render: () => <Framed />,
  parameters: {
    layout: 'fullscreen',
    router: { initialEntries: [`${ROUTES.link}#token=${LINK_TOKEN}`] },
    apolloClient: { resolvers: resolvers(() => ({ token: SESSION })) },
  },
  beforeEach: () => {
    spendCalls.mockClear();
    clearToken();
    return () => clearToken();
  },
} satisfies Meta<typeof LinkPage>;

export default meta;
type Story = StoryObj<typeof meta>;

/** A good link: spent once, kept, and on to the documents. */
export const SignsIn: Story = {
  play: async ({ canvas }) => {
    await expect(await canvas.findByRole('heading', { level: 1, name: 'The documents' })).toBeInTheDocument();
    await expect(spendCalls).toHaveBeenCalledOnce();
    await expect(spendCalls).toHaveBeenCalledWith(LINK_TOKEN);
    await expect(getToken()).toBe(SESSION);
  },
};

/** A link that is spent or expired: said so, the token is out of the address, and an existing session stays. */
export const Invalid: Story = {
  parameters: {
    apolloClient: {
      resolvers: resolvers(() => {
        throw new GraphQLError('Invalid or expired sign-in link', { extensions: { code: 'BAD_USER_INPUT' } });
      }),
    },
  },
  beforeEach: () => setToken(EXISTING),
  play: async ({ canvas }) => {
    await expect(
      await canvas.findByRole('heading', { level: 1, name: 'This sign-in link is invalid or has expired' }),
    ).toBeInTheDocument();
    await waitFor(() => expect(canvas.getByTestId('address')).toHaveTextContent(/^\/auth\/link$/));
    await expect(getToken()).toBe(EXISTING);
  },
};

/** No token at all: the same page, and nothing is asked of the server. */
export const NoToken: Story = {
  parameters: { router: { initialEntries: [ROUTES.link] } },
  play: async ({ canvas }) => {
    await expect(
      await canvas.findByRole('heading', { level: 1, name: 'This sign-in link is invalid or has expired' }),
    ).toBeInTheDocument();
    await expect(spendCalls).not.toHaveBeenCalled();
  },
};
