import type { Meta, StoryObj } from '@storybook/react-vite';
import { expect, fn, userEvent, waitFor, within } from 'storybook/test';
import { VersionLabelDialog } from './version-label-dialog';

/** The label form, on its own: it opens on the label, saves only a change, and an empty one takes the label away. */

const meta = {
  title: 'Domain/VersionLabelDialog',
  component: VersionLabelDialog,
  args: { number: 2, label: 'Before the rewrite', onSave: fn(async () => undefined), onClose: fn() },
} satisfies Meta<typeof VersionLabelDialog>;

export default meta;
type Story = StoryObj<typeof meta>;

/** The dialog, in the page's portal. */
async function dialogOf(canvasElement: HTMLElement) {
  return within(await within(canvasElement.ownerDocument.body).findByRole('dialog', { name: 'Label version 2' }));
}

/** It opens on the label as it stands, and Save waits for a change. */
export const Opens: Story = {
  play: async ({ canvasElement }) => {
    const dialog = await dialogOf(canvasElement);

    await expect(dialog.getByLabelText('Label')).toHaveValue('Before the rewrite');
    await expect(dialog.getByRole('button', { name: 'Save' })).toBeDisabled();
  },
};

/** A new label is trimmed, saved, and the dialog closes. */
export const Saves: Story = {
  args: { label: '' },
  play: async ({ args, canvasElement }) => {
    const dialog = await dialogOf(canvasElement);

    await userEvent.type(dialog.getByLabelText('Label'), '  Final  ');
    await userEvent.click(dialog.getByRole('button', { name: 'Save' }));

    await waitFor(() => expect(args.onSave).toHaveBeenCalledWith('Final'));
    await waitFor(() => expect(args.onClose).toHaveBeenCalled());
  },
};

/** Emptying the field saves no label. */
export const Clears: Story = {
  play: async ({ args, canvasElement }) => {
    const dialog = await dialogOf(canvasElement);

    await userEvent.clear(dialog.getByLabelText('Label'));
    await userEvent.click(dialog.getByRole('button', { name: 'Save' }));

    await waitFor(() => expect(args.onSave).toHaveBeenCalledWith(''));
  },
};

/** The server refuses: the dialog stays open and says why. */
export const Refused: Story = {
  args: {
    onSave: fn(async () => {
      throw new Error('A label can be at most 100 characters.');
    }),
  },
  play: async ({ args, canvasElement }) => {
    const dialog = await dialogOf(canvasElement);

    await userEvent.type(dialog.getByLabelText('Label'), '!');
    await userEvent.click(dialog.getByRole('button', { name: 'Save' }));

    await expect(await dialog.findByText('A label can be at most 100 characters.')).toBeInTheDocument();
    await expect(args.onClose).not.toHaveBeenCalled();
  },
};
