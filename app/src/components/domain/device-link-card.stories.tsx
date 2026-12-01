import type { Meta, StoryObj } from '@storybook/react-vite';
import { expect, userEvent, waitFor, within } from 'storybook/test';
import { DeviceLinkCard } from './device-link-card';

/** Making a link for another device: shown once, as a QR code and as text, and gone when the dialog is. */

const meta = {
  title: 'Domain/DeviceLinkCard',
  component: DeviceLinkCard,
  parameters: {
    apolloClient: {
      resolvers: {
        Mutation: { createSignInLink: () => ({ token: 'link-token', expiresAt: '2026-12-01T12:15:00.000Z' }) },
      },
    },
  },
} satisfies Meta<typeof DeviceLinkCard>;

export default meta;
type Story = StoryObj<typeof meta>;

/** The link is on this browser's address, with its token in the fragment. */
export const Made: Story = {
  play: async ({ canvas, canvasElement }) => {
    await userEvent.click(await canvas.findByRole('button', { name: 'Make a sign-in link' }));
    const body = within(canvasElement.ownerDocument.body);
    const dialog = await waitFor(() => body.getByRole('dialog'));
    await expect(dialog).toHaveTextContent(`${window.location.origin}/auth/link#token=link-token`);
    await waitFor(() => expect(within(dialog).getByRole('img', { name: /QR code/ })).toBeVisible());
    await expect(dialog).toHaveTextContent('Whoever opens it first is signed in as you.');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Done' }));
    await waitFor(() => expect(body.queryByRole('dialog')).toBeNull());
    await expect(body.queryByText(/link-token/)).toBeNull();
  },
};

/** The server refused: said so, with no dialog. */
export const Refused: Story = {
  parameters: {
    apolloClient: {
      resolvers: {
        Mutation: {
          createSignInLink: () => {
            throw new Error('The server is restarting');
          },
        },
      },
    },
  },
  play: async ({ canvas }) => {
    await userEvent.click(await canvas.findByRole('button', { name: 'Make a sign-in link' }));
    await expect(await canvas.findByRole('alert')).toHaveTextContent('The server is restarting');
  },
};
