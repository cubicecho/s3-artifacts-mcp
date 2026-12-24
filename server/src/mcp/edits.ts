/** One replacement in a document's text. */
export interface TextEdit {
  /** What to replace, which the text holds exactly once. */
  old_str: string;
  /** What goes there instead. Empty removes `old_str`. */
  new_str: string;
}

/**
 * Finds every place a string starts in a text, overlapping ones included.
 *
 * @param text - The text.
 * @param wanted - The string. Not empty.
 * @returns The offsets, in order.
 */
function offsetsOf(text: string, wanted: string): number[] {
  const offsets: number[] = [];
  for (let at = text.indexOf(wanted); at !== -1; at = text.indexOf(wanted, at + 1)) {
    offsets.push(at);
  }
  return offsets;
}

/**
 * Applies edits to a text in order, each to what the ones before it left.
 *
 * @param text - The text to edit.
 * @param edits - The edits. An `old_str` is never empty.
 * @returns The text with every edit made.
 * @throws When an `old_str` is missing, or occurs more than once, when its turn comes.
 */
export function applyEdits(text: string, edits: readonly TextEdit[]): string {
  let edited = text;
  for (const [index, { old_str: wanted, new_str: replacement }] of edits.entries()) {
    const [at, ...others] = offsetsOf(edited, wanted);
    const which = `Edit ${index + 1} of ${edits.length}`;
    if (at === undefined) {
      throw new Error(
        `${which}: its old_str was not found. It must match the text exactly, spaces and line breaks included, as the ` +
          'edits before it left it. Nothing was changed.',
      );
    }
    const isAmbiguous = others.length > 0;
    if (isAmbiguous) {
      throw new Error(
        `${which}: its old_str was found ${others.length + 1} times. Add text around it until it matches one place ` +
          'only. Nothing was changed.',
      );
    }
    edited = edited.slice(0, at) + replacement + edited.slice(at + wanted.length);
  }
  return edited;
}
