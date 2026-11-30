import { z } from 'zod';
import { badInput } from './errors.ts';

const idSchema = z.uuid();

/**
 * Checks input against a schema.
 *
 * @typeParam T - What the schema parses to.
 * @param schema - What the input has to look like.
 * @param value - What the caller sent.
 * @returns The parsed value.
 * @throws A BAD_USER_INPUT error carrying the first issue's message.
 */
export function parseOrThrow<T>(schema: z.ZodType<T>, value: unknown): T {
  const result = schema.safeParse(value);
  if (result.success === false) {
    throw badInput(result.error.issues[0]?.message ?? 'Invalid input');
  }
  return result.data;
}

/**
 * The distinct ids of a list, or null when one is not a UUID and so names no row.
 *
 * @param ids - The ids as sent.
 * @returns The ids, each once.
 */
export function distinctIds(ids: readonly unknown[]): string[] | null {
  const parsed = ids.map((id) => idSchema.safeParse(id));
  const isMalformed = parsed.some((result) => result.success === false);
  if (isMalformed) {
    return null;
  }
  return [...new Set(parsed.flatMap((result) => (result.success ? [result.data] : [])))];
}
