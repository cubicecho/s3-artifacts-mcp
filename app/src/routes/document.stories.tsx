import type { Meta, StoryObj } from '@storybook/react-vite';
import { Route, Routes } from 'react-router';
import { expect, userEvent, waitFor, within } from 'storybook/test';
import { MINIO_BUCKET, S3_BUCKET } from '@/components/domain/bucket-fixtures';
import {
  type DocumentFixture,
  documentServer,
  MARKDOWN_DOCUMENT,
  MIXED_DOCUMENTS,
  PDF_DOCUMENT,
  textUrl,
  withVersions,
} from '@/components/domain/document-fixtures';
import { mergeResolvers, shareLinkFixture, shareLinkServer } from '@/components/domain/share-link-fixtures';
import {
  DRAFT_TAG,
  FINANCE_TAG,
  MIXED_TAGS,
  Q4_TAG,
  type TagFixture,
  type TagLinks,
  tagServer,
} from '@/components/domain/tag-fixtures';
import { bucketDocumentsPath, documentPath, documentVersionPath, ROUTES } from '@/lib/routes';
import { DocumentRoute } from './document';

/**
 * A document's page against a mock server built from the real SDL: its preview and details,
 * Rename, Download and Delete, and the not-found and failed rungs. Each preview type has its own
 * story on `DocumentPreviewCard`; this one shows a PDF and Markdown in place.
 */

type ServerOptions = Parameters<typeof documentServer>[2];
type TagOptions = Parameters<typeof tagServer>[2];

/** The tags a story's server holds, which documents carry which, and how the tag half answers. */
interface Tagging {
  tags?: readonly TagFixture[];
  links?: TagLinks;
  options?: TagOptions;
}

/**
 * A story's server, at a document's page.
 *
 * @param path - Where the story opens.
 * @param documents - The documents the server holds.
 * @param options - How its mutations answer.
 * @param tagging - The tags, and who carries them.
 * @returns The story's parameters and the server to inspect in `play`.
 */
function at(
  path: string,
  documents: readonly DocumentFixture[] = MIXED_DOCUMENTS,
  options: ServerOptions = {},
  tagging: Tagging = {},
) {
  const server = documentServer([MINIO_BUCKET, S3_BUCKET], documents, options);
  for (const document of server.documents) {
    document.tags = [...(tagging.links?.[document.id] ?? [])];
  }
  const tags = tagServer(server.documents, tagging.tags ?? MIXED_TAGS, tagging.options);
  // The PDF has one link, so the share card has something to show and a re-key something to revoke.
  const pdf = server.documents.find((document) => document.id === PDF_DOCUMENT.id);
  const sharing = shareLinkServer(
    server.documents,
    pdf === undefined ? [] : [shareLinkFixture(pdf, { label: 'For Dana' })],
  );
  return {
    server,
    sharing,
    tags,
    parameters: {
      apolloClient: { resolvers: mergeResolvers(server.resolvers, sharing.resolvers, tags.resolvers) },
      router: { initialEntries: [path] },
    },
  };
}

/** The page at its route, beside a stand-in for the documents page that a delete goes back to. */
function Routed() {
  return (
    <div className="h-screen">
      <Routes>
        <Route path={ROUTES.document} element={<DocumentRoute />} />
        <Route path={ROUTES.documents} element={<h1>All documents</h1>} />
      </Routes>
    </div>
  );
}

const meta = {
  title: 'Routes/Document',
  component: DocumentRoute,
  render: () => <Routed />,
  parameters: { layout: 'fullscreen', ...at(documentPath(PDF_DOCUMENT.id)).parameters },
} satisfies Meta<typeof DocumentRoute>;

export default meta;
type Story = StoryObj<typeof meta>;

/** A PDF: its title, where it is, the frame, the details, and the three actions. */
export const Pdf: Story = {
  play: async ({ canvas }) => {
    await expect(await canvas.findByRole('heading', { level: 1, name: PDF_DOCUMENT.title })).toBeInTheDocument();
    await expect(canvas.getByText('Artifacts · quarterly-report.pdf')).toBeInTheDocument();
    await expect(await canvas.findByTitle(`Preview of ${PDF_DOCUMENT.title}`)).toBeInTheDocument();
    await expect(canvas.getByRole('button', { name: 'Rename' })).toBeInTheDocument();
    await expect(canvas.getByRole('button', { name: 'Download' })).toBeInTheDocument();
    await expect(canvas.getByRole('button', { name: 'Delete' })).toBeInTheDocument();

    const heading = canvas.getByRole('heading', { level: 2, name: 'Details' });
    const card = heading.closest('[data-slot="card-layout"]');
    if (card instanceof HTMLElement === false) {
      throw new Error('The details are not in a card');
    }
    const details = within(card);
    await expect(details.getByText(PDF_DOCUMENT.objectKey)).toBeInTheDocument();
    await expect(details.getByText(PDF_DOCUMENT.sha256 ?? '')).toBeInTheDocument();
    await expect(details.getByText('application/pdf')).toBeInTheDocument();
    await expect(details.getByRole('link', { name: 'Artifacts' })).toHaveAttribute(
      'href',
      bucketDocumentsPath(MINIO_BUCKET.slug),
    );
    await expect(canvas.getByRole('link', { name: 'Documents' })).toHaveAttribute('href', ROUTES.documents);
  },
};

const rekeying = at(documentPath(PDF_DOCUMENT.id));
/**
 * The page's share links: revoking them all moves the file, every link reads revoked, and the preview asks for a
 * URL signed for the new key.
 */
export const RevokesAllLinks: Story = {
  parameters: rekeying.parameters,
  play: async ({ canvas, canvasElement }) => {
    await expect(await canvas.findByRole('heading', { level: 2, name: 'Share links' })).toBeInTheDocument();
    await expect(await canvas.findByText('For Dana')).toBeInTheDocument();
    await canvas.findByTitle(`Preview of ${PDF_DOCUMENT.title}`);
    const asked = rekeying.server.calls.contentUrl.length;
    await userEvent.click(canvas.getByRole('button', { name: 'Revoke all links' }));
    const confirm = within(await within(canvasElement.ownerDocument.body).findByRole('alertdialog'));
    await userEvent.click(confirm.getByRole('button', { name: 'Revoke all links' }));
    await expect(await canvas.findByText('Revoked')).toBeInTheDocument();
    await waitFor(() => expect(rekeying.server.calls.contentUrl.length).toBeGreaterThan(asked));
    const moved = rekeying.server.documents.find((document) => document.id === PDF_DOCUMENT.id);
    await expect(await canvas.findByText(moved?.objectKey ?? '')).toBeInTheDocument();
  },
};

/** Markdown, drawn as a document under the header. */
export const Markdown: Story = {
  parameters: at(documentPath(MARKDOWN_DOCUMENT.id)).parameters,
  play: async ({ canvas }) => {
    await expect(await canvas.findByRole('heading', { name: 'Release 1.4' })).toBeInTheDocument();
    await expect(canvas.getByText('Reports · release-notes.md')).toBeInTheDocument();
  },
};

/** Notes whose live version 2 replaced a draft that was plain text. */
const UPDATED_NOTES = withVersions(MARKDOWN_DOCUMENT, [
  { contentType: 'text/plain', content: textUrl('text/plain', 'The first draft.') },
  { content: MARKDOWN_DOCUMENT.content },
]);

/** A row of the list shows its version in the preview, drawn by that version's type, with the way back. */
export const ShowsAnEarlierVersion: Story = {
  parameters: at(documentPath(UPDATED_NOTES.id), [UPDATED_NOTES]).parameters,
  play: async ({ canvas }) => {
    await expect(await canvas.findByRole('heading', { name: 'Release 1.4' })).toBeInTheDocument();
    await userEvent.click(await canvas.findByRole('link', { name: /Version 1/ }));

    await expect(await canvas.findByText('The first draft.')).toBeInTheDocument();
    await expect(canvas.getByText('Version 1, which is not the live one.')).toBeInTheDocument();
    await userEvent.click(canvas.getByRole('link', { name: 'Show the live version' }));
    await expect(await canvas.findByRole('heading', { name: 'Release 1.4' })).toBeInTheDocument();
    await expect(canvas.queryByText('The first draft.')).not.toBeInTheDocument();
  },
};

/** Going back to the version shown: the preview and the details are that version's, with no note any more. */
export const GoesBack: Story = {
  parameters: at(documentVersionPath(UPDATED_NOTES.id, 1), [UPDATED_NOTES]).parameters,
  play: async ({ canvas }) => {
    await expect(await canvas.findByText('Version 1, which is not the live one.')).toBeInTheDocument();
    await userEvent.click(await canvas.findByRole('button', { name: 'Make live: Version 1' }));

    await waitFor(() => expect(canvas.queryByText('Version 1, which is not the live one.')).not.toBeInTheDocument());
    await expect(await canvas.findByText('The first draft.')).toBeInTheDocument();
    await expect(canvas.getByText(UPDATED_NOTES.versions?.[0]?.objectKey ?? '')).toBeInTheDocument();
  },
};

/** A number none of its versions has. */
const MISSING_VERSION = 9;

/** A version the document doesn't have shows the live one. */
export const NoSuchVersion: Story = {
  parameters: at(documentVersionPath(UPDATED_NOTES.id, MISSING_VERSION), [UPDATED_NOTES]).parameters,
  play: async ({ canvas }) => {
    await expect(await canvas.findByRole('heading', { name: 'Release 1.4' })).toBeInTheDocument();
    await expect(canvas.queryByText(/not the live one/)).not.toBeInTheDocument();
  },
};

/** The versions can't be read: the preview says so, and never shows the live version as the one asked for. */
export const VersionsFailWhileShowingAnEarlierVersion: Story = {
  parameters: at(documentVersionPath(UPDATED_NOTES.id, 1), [UPDATED_NOTES], {
    failVersions: 'The database is not answering',
  }).parameters,
  play: async ({ canvas }) => {
    await expect(await canvas.findByText('Could not load version 1')).toBeInTheDocument();
    // One in the preview and one in the versions list.
    await expect(canvas.getAllByRole('button', { name: 'Try again' })).toHaveLength(2);
    await expect(canvas.queryByRole('heading', { name: 'Release 1.4' })).not.toBeInTheDocument();
  },
};

const rekeyingShown = at(documentVersionPath(UPDATED_NOTES.id, 1), [UPDATED_NOTES]);
/** Revoking every link moves the version shown too, so its preview asks for a URL signed for its new key. */
export const RevokesWhileShowingAnEarlierVersion: Story = {
  parameters: rekeyingShown.parameters,
  play: async ({ canvas, canvasElement }) => {
    await canvas.findByText('The first draft.');
    const asked = rekeyingShown.server.calls.contentUrl.length;
    await userEvent.click(canvas.getByRole('button', { name: 'Revoke all links' }));
    const confirm = within(await within(canvasElement.ownerDocument.body).findByRole('alertdialog'));
    await userEvent.click(confirm.getByRole('button', { name: 'Revoke all links' }));

    await waitFor(() => expect(rekeyingShown.server.calls.contentUrl.length).toBeGreaterThan(asked));
    await expect(rekeyingShown.server.calls.contentUrl.at(-1)?.version).toBe(1);
    await expect(await canvas.findByText('The first draft.')).toBeInTheDocument();
  },
};

const downloading = at(documentPath(PDF_DOCUMENT.id));
/** Download asks for a fresh attachment URL when pressed, not before. */
export const Download: Story = {
  parameters: downloading.parameters,
  play: async ({ canvas }) => {
    await canvas.findByTitle(`Preview of ${PDF_DOCUMENT.title}`);
    await expect(downloading.server.calls.contentUrl.filter((call) => call.download)).toHaveLength(0);
    await userEvent.click(canvas.getByRole('button', { name: 'Download' }));
    await waitFor(() =>
      expect(downloading.server.calls.contentUrl).toContainEqual({ id: PDF_DOCUMENT.id, download: true }),
    );
  },
};

const renaming = at(documentPath(PDF_DOCUMENT.id));
/** Rename is a dialog with a Save; the new title is the page's once it is saved. */
export const Rename: Story = {
  parameters: renaming.parameters,
  play: async ({ canvas, canvasElement }) => {
    await userEvent.click(await canvas.findByRole('button', { name: 'Rename' }));
    const dialog = within(await within(canvasElement.ownerDocument.body).findByRole('dialog'));
    const field = dialog.getByLabelText(/^Title/);
    await expect(field).toHaveValue(PDF_DOCUMENT.title);
    await userEvent.clear(field);
    await userEvent.type(field, 'Q3 report');
    await userEvent.click(dialog.getByRole('button', { name: 'Save' }));
    await expect(await canvas.findByRole('heading', { level: 1, name: 'Q3 report' })).toBeInTheDocument();
    await expect(renaming.server.documents.find((document) => document.id === PDF_DOCUMENT.id)?.title).toBe(
      'Q3 report',
    );
  },
};

/** A refused rename keeps the dialog open and says why. */
export const RenameRefused: Story = {
  parameters: at(documentPath(PDF_DOCUMENT.id), MIXED_DOCUMENTS, { renameRefusal: 'A title is at most 200 characters' })
    .parameters,
  play: async ({ canvas, canvasElement }) => {
    await userEvent.click(await canvas.findByRole('button', { name: 'Rename' }));
    const dialog = within(await within(canvasElement.ownerDocument.body).findByRole('dialog'));
    await userEvent.type(dialog.getByLabelText(/^Title/), ' again');
    await userEvent.click(dialog.getByRole('button', { name: 'Save' }));
    await expect(await dialog.findByText('A title is at most 200 characters')).toBeInTheDocument();
    // The page behind the open dialog is hidden from the accessibility tree, so it is read by text.
    await expect(canvas.getByText(PDF_DOCUMENT.title, { selector: 'h1' })).toBeInTheDocument();
  },
};

const deleting = at(documentPath(PDF_DOCUMENT.id));
/** Delete asks first, saying the object leaves the bucket too, then goes back to the list. */
export const Delete: Story = {
  parameters: deleting.parameters,
  play: async ({ canvas, canvasElement }) => {
    await userEvent.click(await canvas.findByRole('button', { name: 'Delete' }));
    const question = within(await within(canvasElement.ownerDocument.body).findByRole('alertdialog'));
    await expect(question.getByText(/removed from the bucket “Artifacts”/)).toBeInTheDocument();
    await userEvent.click(question.getByRole('button', { name: 'Delete' }));
    await expect(await canvas.findByRole('heading', { name: 'All documents' })).toBeInTheDocument();
    await expect(deleting.server.documents.some((document) => document.id === PDF_DOCUMENT.id)).toBe(false);
  },
};

/** The bucket refuses the delete: the document stays, and the page says why. */
export const DeleteRefused: Story = {
  parameters: at(documentPath(PDF_DOCUMENT.id), MIXED_DOCUMENTS, {
    deleteRefusal: 'The bucket refused the delete: AccessDenied',
  }).parameters,
  play: async ({ canvas, canvasElement }) => {
    await userEvent.click(await canvas.findByRole('button', { name: 'Delete' }));
    const question = within(await within(canvasElement.ownerDocument.body).findByRole('alertdialog'));
    await userEvent.click(question.getByRole('button', { name: 'Delete' }));
    await expect(await canvas.findByText(`Could not delete “${PDF_DOCUMENT.title}”`)).toBeInTheDocument();
    await expect(canvas.getByText('The bucket refused the delete: AccessDenied')).toBeInTheDocument();
    await expect(await canvas.findByRole('heading', { level: 1, name: PDF_DOCUMENT.title })).toBeInTheDocument();
  },
};

const MOVE_ID = '7a000001-1b2c-4d3e-8f40-516273849506';
/** Long enough for the page's next poll. */
const POLLED = { timeout: 6000 };

/**
 * Opens the move dialog and picks the other bucket.
 *
 * @param canvasElement - The story's root.
 * @returns The dialog.
 */
async function pickOtherBucket(canvasElement: HTMLElement) {
  const body = within(canvasElement.ownerDocument.body);
  await userEvent.click(await body.findByRole('button', { name: 'Move' }));
  const dialog = within(await body.findByRole('dialog'));
  await expect(dialog.getByText('Every share link for it stops working')).toBeInTheDocument();
  const trigger = dialog.getByRole('combobox', { name: /Move to/ });
  await waitFor(() => expect(trigger).toBeEnabled());
  await userEvent.click(trigger);
  await expect(body.queryByRole('option', { name: MINIO_BUCKET.name })).not.toBeInTheDocument();
  await userEvent.click(await body.findByRole('option', { name: S3_BUCKET.name }));
  await waitFor(() => expect(body.queryByRole('option')).not.toBeInTheDocument());
  return dialog;
}

const moving = at(documentPath(PDF_DOCUMENT.id));
/** Move picks another bucket, shows how far it has got, and the page is at the new bucket once it is done. */
export const Move: Story = {
  parameters: moving.parameters,
  play: async ({ canvas, canvasElement }) => {
    const dialog = await pickOtherBucket(canvasElement);
    await userEvent.click(dialog.getByRole('button', { name: 'Move' }));
    await expect(await canvas.findByText('Moving to Reports')).toBeInTheDocument();
    await expect(moving.server.calls.moveDocument).toEqual([{ id: PDF_DOCUMENT.id, bucketId: S3_BUCKET.id }]);
    await waitFor(() => expect(canvas.getByRole('button', { name: 'Move' })).toHaveAttribute('aria-disabled', 'true'));
    await expect(await canvas.findByText('Reports · quarterly-report.pdf', {}, POLLED)).toBeInTheDocument();
    await expect(canvas.queryByText('Moving to Reports')).not.toBeInTheDocument();
    await waitFor(() =>
      expect(canvas.getByRole('button', { name: 'Move' })).not.toHaveAttribute('aria-disabled', 'true'),
    );
  },
};

/** A refused move keeps the dialog open and says why. */
export const MoveRefused: Story = {
  parameters: at(documentPath(PDF_DOCUMENT.id), MIXED_DOCUMENTS, {
    moveRefusal: 'The document is already being moved.',
  }).parameters,
  play: async ({ canvasElement }) => {
    const dialog = await pickOtherBucket(canvasElement);
    await userEvent.click(dialog.getByRole('button', { name: 'Move' }));
    await expect(await dialog.findByText('The document is already being moved.')).toBeInTheDocument();
    await userEvent.click(dialog.getByRole('button', { name: 'Cancel' }));
    const body = within(canvasElement.ownerDocument.body);
    await userEvent.click(await body.findByRole('button', { name: /discard/i }));
    await waitFor(() => expect(body.queryByRole('dialog')).not.toBeInTheDocument());
  },
};

/** A move that fails says why, leaves the document where it was, and can be dismissed. */
export const MoveFailed: Story = {
  parameters: at(documentPath(PDF_DOCUMENT.id), MIXED_DOCUMENTS, {
    moveFailure: 'The other bucket refused the file (AccessDenied).',
  }).parameters,
  play: async ({ canvas, canvasElement }) => {
    const dialog = await pickOtherBucket(canvasElement);
    await userEvent.click(dialog.getByRole('button', { name: 'Move' }));
    await expect(await canvas.findByText('Could not move it to Reports', {}, POLLED)).toBeInTheDocument();
    await expect(canvas.getByText('The other bucket refused the file (AccessDenied).')).toBeInTheDocument();
    await expect(canvas.getByText('Artifacts · quarterly-report.pdf')).toBeInTheDocument();
    await userEvent.click(canvas.getByRole('button', { name: 'Dismiss' }));
    await waitFor(() => expect(canvas.queryByText('Could not move it to Reports')).not.toBeInTheDocument());
  },
};

/** Part way through a move someone started earlier, at a phone's width. */
export const Moving: Story = {
  globals: { viewport: { value: 'mobile1' } },
  parameters: at(documentPath(PDF_DOCUMENT.id), [
    {
      ...PDF_DOCUMENT,
      move: { id: MOVE_ID, toBucketId: S3_BUCKET.id, state: 'copying', bytesCopied: 241_056, error: null },
    },
  ]).parameters,
  play: async ({ canvas, canvasElement }) => {
    await expect(await canvas.findByRole('progressbar', { name: 'Move progress' })).toHaveAttribute(
      'aria-valuenow',
      '241056',
    );
    await expect(canvas.getByRole('button', { name: 'Move' })).toHaveAttribute('aria-disabled', 'true');
    await expect(canvasElement.scrollWidth).toBeLessThanOrEqual(canvasElement.clientWidth);
  },
};

/** With one bucket there is nowhere to move it, and the dialog says so. */
export const NowhereToMove: Story = {
  parameters: (() => {
    const { parameters, server } = at(documentPath(PDF_DOCUMENT.id));
    server.buckets.splice(1);
    return parameters;
  })(),
  play: async ({ canvas, canvasElement }) => {
    await userEvent.click(await canvas.findByRole('button', { name: 'Move' }));
    const body = within(canvasElement.ownerDocument.body);
    const dialog = within(await body.findByRole('dialog'));
    await expect(await dialog.findByText('There is no other bucket')).toBeInTheDocument();
    await expect(dialog.getByRole('button', { name: 'Move' })).toBeDisabled();
    await userEvent.click(dialog.getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(body.queryByRole('dialog')).not.toBeInTheDocument());
  },
};

/** An id that names nothing: a not-found page, not an error. */
export const NotFound: Story = {
  parameters: at(documentPath('00000000-0000-4000-8000-000000000000')).parameters,
  play: async ({ canvas }) => {
    await expect(await canvas.findByRole('heading', { level: 1, name: 'Document not found' })).toBeInTheDocument();
    await expect(canvas.queryByRole('button', { name: /try again/i })).not.toBeInTheDocument();
  },
};

/** An id that is not even a UUID answers NOT_FOUND, which is the same not-found page. */
export const NotAnId: Story = {
  parameters: at(documentPath('not-an-id')).parameters,
  play: async ({ canvas }) => {
    await expect(await canvas.findByRole('heading', { level: 1, name: 'Document not found' })).toBeInTheDocument();
  },
};

/** Before the answer lands. */
export const Loading: Story = {
  parameters: {
    ...at(documentPath(PDF_DOCUMENT.id)).parameters,
    apolloClient: { resolvers: at(documentPath(PDF_DOCUMENT.id)).server.resolvers, delay: 100_000 },
  },
  play: async ({ canvas }) => {
    await expect(canvas.getByRole('status')).toHaveAccessibleName('Loading');
    await expect(canvas.queryByText('Document not found')).not.toBeInTheDocument();
  },
};

/** The server failed: the reason and a retry, never "not found". */
export const Failed: Story = {
  parameters: {
    router: { initialEntries: [documentPath(PDF_DOCUMENT.id)] },
    apolloClient: {
      resolvers: {
        Query: {
          document: () => {
            throw new Error('The database is not answering');
          },
        },
      },
    },
  },
  play: async ({ canvas }) => {
    await expect(await canvas.findByText(/Could not load this document/)).toBeInTheDocument();
    await expect(canvas.getByRole('button', { name: /try again/i })).toBeInTheDocument();
    await expect(canvas.queryByText('Document not found')).not.toBeInTheDocument();
  },
};

/** An upload still on its way has no preview yet, and says so. */
export const StillUploading: Story = {
  parameters: at(documentPath(PDF_DOCUMENT.id), [{ ...PDF_DOCUMENT, status: 'pending_upload', sha256: null }])
    .parameters,
  play: async ({ canvas }) => {
    await expect(await canvas.findByText('This upload has not finished')).toBeInTheDocument();
    await expect(canvas.queryByTitle(`Preview of ${PDF_DOCUMENT.title}`)).not.toBeInTheDocument();
  },
};

/** Phone width: the header's buttons wrap, the details fit, and nothing scrolls sideways. */
export const Narrow: Story = {
  globals: { viewport: { value: 'mobile1' } },
  play: async ({ canvas, canvasElement }) => {
    await expect(await canvas.findByRole('button', { name: 'Delete' })).toBeVisible();
    await expect(canvas.getByText(PDF_DOCUMENT.sha256 ?? '')).toBeVisible();
    await expect(canvasElement.scrollWidth).toBeLessThanOrEqual(canvasElement.clientWidth);
  },
};

/**
 * The page's tags card.
 *
 * @param canvasElement - The story's root.
 * @returns Queries within it.
 */
async function tagsCard(canvasElement: HTMLElement) {
  const heading = await within(canvasElement).findByRole('heading', { level: 2, name: 'Tags' });
  const card = heading.closest('[data-slot="card-layout"]');
  if (card instanceof HTMLElement === false) {
    throw new Error('The tags are not in a card');
  }
  return within(card);
}

/**
 * Opens the tag picker's menu.
 *
 * @param canvasElement - The story's root.
 * @returns The menu, in the page's portal.
 */
async function openPicker(canvasElement: HTMLElement) {
  const card = await tagsCard(canvasElement);
  const trigger = card.getByRole('combobox', { name: `Tags of ${PDF_DOCUMENT.title}` });
  await waitFor(() => expect(trigger).toBeEnabled());
  await userEvent.click(trigger);
  return within(await within(canvasElement.ownerDocument.body).findByRole('dialog', { name: 'Choose tags' }));
}

/** Closes the picker's menu, so it leaves nothing hidden from the stories after it. */
async function closePicker(canvasElement: HTMLElement) {
  await userEvent.keyboard('{Escape}');
  await waitFor(() =>
    expect(within(canvasElement.ownerDocument.body).queryByRole('dialog', { name: 'Choose tags' })).toBeNull(),
  );
}

const tagged = at(documentPath(PDF_DOCUMENT.id), MIXED_DOCUMENTS, {}, { links: { [PDF_DOCUMENT.id]: [FINANCE_TAG] } });
/** The document's tags are chips on the picker, and picking another saves the whole set at once. */
export const Tags: Story = {
  parameters: tagged.parameters,
  play: async ({ canvasElement }) => {
    const card = await tagsCard(canvasElement);
    const trigger = card.getByRole('combobox', { name: `Tags of ${PDF_DOCUMENT.title}` });
    await waitFor(() => expect(trigger).toHaveTextContent(FINANCE_TAG.name));
    const menu = await openPicker(canvasElement);
    await userEvent.click(menu.getByRole('option', { name: Q4_TAG.name }));
    await waitFor(() =>
      expect(tagged.tags.calls.setDocumentTags).toContainEqual({
        documentId: PDF_DOCUMENT.id,
        tagIds: [FINANCE_TAG.id, Q4_TAG.id],
      }),
    );
    await closePicker(canvasElement);
    await waitFor(() => expect(trigger).toHaveTextContent(Q4_TAG.name));
    await expect(card.getByRole('link', { name: 'Manage tags' })).toHaveAttribute('href', ROUTES.tags);
  },
};

const making = at(documentPath(PDF_DOCUMENT.id), MIXED_DOCUMENTS, {}, { links: { [PDF_DOCUMENT.id]: [DRAFT_TAG] } });
/** A name no tag has makes the tag and puts it on, in one go. */
export const MakesATagInline: Story = {
  parameters: making.parameters,
  play: async ({ canvasElement }) => {
    const menu = await openPicker(canvasElement);
    await userEvent.type(menu.getByRole('combobox', { name: 'Find a tag' }), 'Contracts');
    await userEvent.click(await menu.findByRole('option', { name: /Make the tag “Contracts”/ }));
    await waitFor(() => expect(making.tags.tags.map((tag) => tag.name)).toContain('Contracts'));
    const made = making.tags.tags.find((tag) => tag.name === 'Contracts');
    await waitFor(() =>
      expect(making.tags.calls.setDocumentTags).toContainEqual({
        documentId: PDF_DOCUMENT.id,
        tagIds: [DRAFT_TAG.id, made?.id],
      }),
    );
    await closePicker(canvasElement);
    const card = await tagsCard(canvasElement);
    await waitFor(() =>
      expect(card.getByRole('combobox', { name: `Tags of ${PDF_DOCUMENT.title}` })).toHaveTextContent('Contracts'),
    );
  },
};

/** The server refuses a change: the card says why, and the picker goes back to the tags the document has. */
export const TaggingRefused: Story = {
  parameters: at(
    documentPath(PDF_DOCUMENT.id),
    MIXED_DOCUMENTS,
    {},
    { links: { [PDF_DOCUMENT.id]: [FINANCE_TAG] }, options: { tagRefusal: 'Tag not found.' } },
  ).parameters,
  play: async ({ canvasElement }) => {
    const menu = await openPicker(canvasElement);
    await userEvent.click(menu.getByRole('option', { name: Q4_TAG.name }));
    await closePicker(canvasElement);
    const card = await tagsCard(canvasElement);
    await expect(await card.findByText('Could not change the tags')).toBeInTheDocument();
    const trigger = card.getByRole('combobox', { name: `Tags of ${PDF_DOCUMENT.title}` });
    await waitFor(() => expect(trigger).not.toHaveTextContent(Q4_TAG.name));
    await expect(trigger).toHaveTextContent(FINANCE_TAG.name);
  },
};

/** The tags cannot be read: the card says so, with a retry, and the rest of the page stands. */
export const TagsFailed: Story = {
  parameters: at(
    documentPath(PDF_DOCUMENT.id),
    MIXED_DOCUMENTS,
    {},
    { options: { failTags: 'The database is not answering' } },
  ).parameters,
  play: async ({ canvasElement }) => {
    const card = await tagsCard(canvasElement);
    await expect(await card.findByText(/Could not load your tags/)).toBeInTheDocument();
    await expect(card.getByRole('button', { name: /try again/i })).toBeInTheDocument();
    await expect(within(canvasElement).getByRole('heading', { level: 2, name: 'Details' })).toBeInTheDocument();
  },
};
