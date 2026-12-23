import { DOCUMENT_DEFAULTS } from '../core/defaults.ts';

// Where a version's bytes live in its document's bucket: `<objectId>-v<number>-<safe filename>`, at the top level.
// The uuid keeps keys unique without a lookup, and the number and filename still tell anyone browsing the
// bucket what the object is (D11).

/** Anything outside the characters every S3-compatible service and every shell take without quoting. */
const UNSAFE_RUN = /[^A-Za-z0-9._-]+/g;
/** Combining marks, which NFKD splits off accented letters so the letter itself survives. */
const COMBINING_MARKS = /\p{M}/gu;
/** Separators and dots at either end, which read as hidden files or leave a dangling hyphen. */
const EDGE_PUNCTUATION = /^[-.]+|[-.]+$/g;
/** An extension worth keeping: a dot and a short run of letters and digits at the end. */
const EXTENSION = /\.[A-Za-z0-9]{1,16}$/;
/** What the name part becomes when nothing safe is left of the filename. */
const FALLBACK_NAME = 'file';
/** Joins the parts of a key. */
const SEPARATOR = '-';
/** What a version's number follows. */
const VERSION_PREFIX = 'v';

/**
 * Makes a filename safe for an object key: ASCII letters, digits, `.`, `_` and `-` only, no `/`,
 * capped in length with its extension kept.
 *
 * @param filename - The name the file was uploaded as.
 * @param [maxLength] - The longest result, in characters.
 * @returns The safe name. Never empty.
 */
export function safeKeyName(filename: string, maxLength: number = DOCUMENT_DEFAULTS.keyFilenameMaxLength): string {
  const ascii = filename.normalize('NFKD').replace(COMBINING_MARKS, '');
  const safe = ascii.replace(UNSAFE_RUN, SEPARATOR);
  // Read before the edges are trimmed, so a name with nothing safe before its extension keeps it (`file.pdf`).
  const extension = EXTENSION.exec(safe)?.[0] ?? '';
  const base = safe.slice(0, safe.length - extension.length).replace(EDGE_PUNCTUATION, '');
  const room = Math.max(maxLength - extension.length, 1);
  const cut = base.slice(0, room).replace(EDGE_PUNCTUATION, '');
  return `${cut === '' ? FALLBACK_NAME : cut}${extension}`.slice(0, maxLength);
}

/**
 * The key a version's bytes are stored at.
 *
 * @param objectId - A uuid no other key has: the document's id for its first upload, a fresh one otherwise.
 * @param version - The version's number.
 * @param filename - The name the file was uploaded as.
 * @returns `<objectId>-v<version>-<safe filename>`.
 */
export function objectKeyFor(objectId: string, version: number, filename: string): string {
  return [objectId, `${VERSION_PREFIX}${version}`, safeKeyName(filename)].join(SEPARATOR);
}
