import type { Meta, StoryObj } from '@storybook/react-vite';
import { expect, userEvent, waitFor, within } from 'storybook/test';
import { documentPath, documentVersionPath } from '@/lib/routes';
import { MINIO_BUCKET, S3_BUCKET } from './bucket-fixtures';
import { type DocumentFixture, documentServer, MARKDOWN_DOCUMENT, withVersions } from './document-fixtures';
import { DocumentVersions } from './document-versions';

/**
 * A document's versions on its page, against a mock server built from the real SDL: which one is live, going back to
 * an earlier one, and a refusal.
 */

/** Notes an agent has rewritten twice. */
const UPDATED_DOCUMENT = withVersions(MARKDOWN_DOCUMENT, [
  { size: 512, createdAt: '2026-11-16T08:00:00.000Z' },
  { size: 812, label: 'Added the folder change', createdBy: 'mcp', createdAt: '2026-11-17T08:00:00.000Z' },
  { size: 2048, createdBy: 'mcp', createdAt: '2026-11-18T08:00:00.000Z' },
]);
/** The same notes after the owner went back to version 1. */
const ROLLED_BACK_DOCUMENT = withVersions(MARKDOWN_DOCUMENT, UPDATED_DOCUMENT.versions ?? [], 1);
const MANY_VERSIONS = 12;

type ServerOptions = Parameters<typeof documentServer>[2];

/**
 * A story's server and the card for its one document.
 *
 * @param document - The document the card is for.
 * @param options - How the server answers.
 * @returns The story's args and parameters, and the server to inspect in `play`.
 */
function served(document: DocumentFixture, options: ServerOptions = {}) {
  const server = documentServer([MINIO_BUCKET, S3_BUCKET], [document], options);
  return {
    server,
    story: {
      args: { documentId: document.id, filename: document.filename, shownNumber: 0 },
      parameters: { apolloClient: { resolvers: server.resolvers } },
    },
  };
}

const meta = {
  title: 'Domain/DocumentVersions',
  component: DocumentVersions,
  ...served(UPDATED_DOCUMENT).story,
} satisfies Meta<typeof DocumentVersions>;

export default meta;
type Story = StoryObj<typeof meta>;

/** The list's rows, top to bottom. */
async function rowsOf(canvas: ReturnType<typeof within>): Promise<HTMLElement[]> {
  return within(await canvas.findByRole('list', { name: 'Versions' })).getAllByRole('listitem');
}

/** Several versions: newest first, each with its number, label, author, size and date, the live one marked in words. */
export const Several: Story = {
  play: async ({ canvas }) => {
    const [third, second, first] = await rowsOf(canvas);

    await expect(within(third).getByText('Version 3')).toBeInTheDocument();
    await expect(within(third).getByText('Live')).toBeInTheDocument();
    await expect(within(third).queryByRole('button', { name: /^Make live/ })).not.toBeInTheDocument();
    await expect(within(second).getByText('Version 2 · Added the folder change')).toBeInTheDocument();
    await expect(within(second).getByText(/^Added by an MCP client · 812 B · .*2026/)).toBeInTheDocument();
    await expect(within(first).getByText(/^Added by you · 512 B · .*2026/)).toBeInTheDocument();
    await expect(within(first).queryByText('Live')).not.toBeInTheDocument();
  },
};

/** The one version every document has: it is live, and there is nothing to go back to. */
export const One: Story = {
  ...served(MARKDOWN_DOCUMENT).story,
  play: async ({ canvas }) => {
    const rows = await rowsOf(canvas);

    await expect(rows).toHaveLength(1);
    await expect(within(rows[0]).getByText('Live')).toBeInTheDocument();
    await expect(canvas.queryByRole('button', { name: /^Make live/ })).not.toBeInTheDocument();
  },
};

/** The live version is not the newest one. */
export const LiveIsNotTheNewest: Story = {
  ...served(ROLLED_BACK_DOCUMENT).story,
  play: async ({ canvas }) => {
    const [third, , first] = await rowsOf(canvas);

    await expect(within(first).getByText('Live')).toBeInTheDocument();
    await expect(within(third).getByRole('button', { name: 'Make live: Version 3' })).toBeEnabled();
  },
};

const rollingBack = served(UPDATED_DOCUMENT);
/** Make live moves the badge at once, and the version left behind can be made live again. */
export const MakesLive: Story = {
  ...rollingBack.story,
  play: async ({ canvas }) => {
    await userEvent.click(await canvas.findByRole('button', { name: 'Make live: Version 1' }));

    await expect(await canvas.findByRole('button', { name: 'Make live: Version 3' })).toBeInTheDocument();
    const [, , first] = await rowsOf(canvas);
    await expect(within(first).getByText('Live')).toBeInTheDocument();
    await expect(rollingBack.server.calls.setLiveVersion).toEqual([UPDATED_DOCUMENT.versions?.[0]?.id]);
  },
};

/** A refused rollback says why, and the live version stays. */
export const Refused: Story = {
  ...served(UPDATED_DOCUMENT, { setLiveRefusal: 'The file of version 1 is not in the bucket.' }).story,
  play: async ({ canvas }) => {
    await userEvent.click(await canvas.findByRole('button', { name: 'Make live: Version 1' }));

    await expect(await canvas.findByText('Could not make version 1 live')).toBeInTheDocument();
    await expect(canvas.getByText('The file of version 1 is not in the bucket.')).toBeInTheDocument();
    const [third] = await rowsOf(canvas);
    await expect(within(third).getByText('Live')).toBeInTheDocument();
  },
};

/** The version in the preview is marked in words, and each row leads to its own. */
export const ShowsAnother: Story = {
  args: { ...served(UPDATED_DOCUMENT).story.args, shownNumber: 1 },
  play: async ({ canvas }) => {
    const [third, second, first] = await rowsOf(canvas);

    await expect(within(first).getByText('Shown')).toBeInTheDocument();
    await expect(within(first).getByRole('link')).toHaveAttribute('aria-current', 'page');
    await expect(within(second).getByRole('link')).toHaveAttribute('href', documentVersionPath(UPDATED_DOCUMENT.id, 2));
    await expect(within(third).getByRole('link')).toHaveAttribute('href', documentPath(UPDATED_DOCUMENT.id));
  },
};

const downloading = served(UPDATED_DOCUMENT);
/** Download asks for an attachment URL of that version, when pressed. */
export const Downloads: Story = {
  ...downloading.story,
  play: async ({ canvas }) => {
    await userEvent.click(await canvas.findByRole('button', { name: 'Download Version 1' }));

    await waitFor(() =>
      expect(downloading.server.calls.contentUrl).toEqual([{ id: UPDATED_DOCUMENT.id, download: true, version: 1 }]),
    );
  },
};

const labelling = served(UPDATED_DOCUMENT);
/** Label opens on the version's own label, and the row shows the new one once it is saved. */
export const Labels: Story = {
  ...labelling.story,
  play: async ({ canvas, canvasElement }) => {
    await userEvent.click(await canvas.findByRole('button', { name: 'Label Version 2' }));
    const page = within(canvasElement.ownerDocument.body);
    const dialog = within(await page.findByRole('dialog', { name: 'Label version 2' }));
    const field = dialog.getByLabelText('Label');
    await expect(field).toHaveValue('Added the folder change');
    await userEvent.clear(field);
    await userEvent.type(field, 'Folders');
    await userEvent.click(dialog.getByRole('button', { name: 'Save' }));

    await expect(await canvas.findByText('Version 2 · Folders')).toBeInTheDocument();
    await waitFor(() => expect(page.queryByRole('dialog')).not.toBeInTheDocument());
    await expect(labelling.server.calls.labelVersion).toEqual([
      { id: UPDATED_DOCUMENT.versions?.[1]?.id, label: 'Folders' },
    ]);
  },
};

/** A long history lists the newest, and the rest on request. */
export const Many: Story = {
  ...served(
    withVersions(
      MARKDOWN_DOCUMENT,
      Array.from({ length: MANY_VERSIONS }, () => ({})),
    ),
  ).story,
  play: async ({ canvas }) => {
    await expect(await rowsOf(canvas)).toHaveLength(10);

    await userEvent.click(canvas.getByRole('button', { name: 'Show all 12 versions' }));

    await waitFor(async () => expect(await rowsOf(canvas)).toHaveLength(MANY_VERSIONS));
    await expect(canvas.queryByRole('button', { name: /^Show all/ })).not.toBeInTheDocument();
  },
};

/** Before the answer lands. */
export const Loading: Story = {
  parameters: { apolloClient: { resolvers: served(UPDATED_DOCUMENT).server.resolvers, delay: 100_000 } },
  play: async ({ canvas }) => {
    await expect(canvas.getByRole('heading', { name: 'Versions' })).toBeInTheDocument();
    await expect(canvas.getByRole('status')).toBeInTheDocument();
    await expect(canvas.queryByRole('list')).not.toBeInTheDocument();
  },
};

/** The server failed: the reason and a retry, never an empty list. */
export const Failed: Story = {
  ...served(UPDATED_DOCUMENT, { failVersions: 'The database is not answering' }).story,
  play: async ({ canvas }) => {
    await expect(await canvas.findByText(/Could not load the versions/)).toBeInTheDocument();
    await expect(canvas.getByRole('button', { name: /try again/i })).toBeInTheDocument();
  },
};
