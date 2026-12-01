import type { Meta, StoryObj } from '@storybook/react-vite';
import { GraphQLError } from 'graphql';
import { expect, fn, userEvent, waitFor, within } from 'storybook/test';
import { AccountCard } from './account-card';

/** The owner's address, which can be changed only while nothing has verified it. */

const changes = fn();

const meta = {
  title: 'Domain/AccountCard',
  component: AccountCard,
  args: { email: 'ownr@example.com', emailVerified: false },
  parameters: {
    apolloClient: {
      resolvers: {
        Mutation: {
          changeEmail: (_parent: unknown, args: { email: string }) => {
            changes(args.email);
            return { id: '9c1f0a6e-5d33-4f1b-8e27-0a9b8c7d6e5f', email: args.email, emailVerified: false };
          },
        },
      },
    },
  },
  beforeEach: () => {
    changes.mockClear();
  },
} satisfies Meta<typeof AccountCard>;

export default meta;
type Story = StoryObj<typeof meta>;

/** Unverified: fixed in a dialog, which closes once it is saved. */
export const Unverified: Story = {
  play: async ({ canvas, canvasElement }) => {
    await expect(await canvas.findByText('ownr@example.com (not verified)')).toBeInTheDocument();
    await userEvent.click(canvas.getByRole('button', { name: 'Change email' }));
    const body = within(canvasElement.ownerDocument.body);
    const dialog = await waitFor(() => body.getByRole('dialog'));
    const field = within(dialog).getByRole('textbox', { name: /email/i });
    await userEvent.clear(field);
    await userEvent.type(field, 'owner@example.com');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(body.queryByRole('dialog')).toBeNull());
    await expect(changes).toHaveBeenCalledOnce();
    await expect(changes).toHaveBeenCalledWith('owner@example.com');
  },
};

/** Verified: nothing to change. */
export const Verified: Story = {
  args: { email: 'owner@example.com', emailVerified: true },
  play: async ({ canvas }) => {
    await expect(await canvas.findByText('owner@example.com')).toBeInTheDocument();
    await expect(canvas.queryByRole('button', { name: 'Change email' })).toBeNull();
    await expect(canvas.getByRole('button', { name: 'Sign out' })).toBeInTheDocument();
  },
};

/** Verified meanwhile on another device: the server refuses, and the dialog says why. */
export const Refused: Story = {
  parameters: {
    apolloClient: {
      resolvers: {
        Mutation: {
          changeEmail: () => {
            throw new GraphQLError('This address has been verified, so it cannot be changed here.', {
              extensions: { code: 'BAD_USER_INPUT' },
            });
          },
        },
      },
    },
  },
  play: async ({ canvas, canvasElement }) => {
    await userEvent.click(await canvas.findByRole('button', { name: 'Change email' }));
    const body = within(canvasElement.ownerDocument.body);
    const dialog = await waitFor(() => body.getByRole('dialog'));
    await userEvent.type(within(dialog).getByRole('textbox', { name: /email/i }), 'x');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(within(dialog).getByRole('alert')).toHaveTextContent('has been verified'));
    await userEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    const discard = await waitFor(() => body.getByRole('button', { name: /discard/i }));
    await userEvent.click(discard);
    await waitFor(() => expect(body.queryByRole('dialog')).toBeNull());
  },
};
