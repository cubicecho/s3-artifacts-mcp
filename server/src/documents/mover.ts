import { createHash } from 'node:crypto';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { DB } from '@cubicecho/s3-artifacts-mcp-db';
import {
  type Document,
  type DocumentMove,
  DocumentMoveState,
  documentMoves,
  documents,
  documentVersions,
} from '@cubicecho/s3-artifacts-mcp-db/schema';
import { and, eq, ne } from 'drizzle-orm';
import { MOVE_DEFAULTS, type MoveSettings } from '../core/defaults.ts';
import { errorMessage } from '../core/errors.ts';
import { SecretUnreadableError } from '../core/secrets.ts';
import { MS_PER_SECOND, SECONDS_PER_MINUTE } from '../core/wire.ts';
import type { StorageRegistry } from '../storage/registry.ts';
import { describeStorageError, type Storage } from '../storage/storage.ts';
import { SECRET_UNREADABLE_MESSAGE } from './bucket-storage.ts';

// Moves a document's bytes to another bucket in the background. The order is the re-key's (rekey.ts): copy, point
// the row at the copy, delete the old object, and go back if that delete is refused, since the old share links
// would still work. The bytes always stream through the server, because two buckets need share no provider.
// Every step is guarded on the move's state, so a step that lost a race does nothing.

const SHA256 = 'sha256';
const HEX = 'hex';

/** Why a move stopped, in words the owner reads. */
const MoveProblem = {
  Interrupted: 'The server restarted before the file was copied. Move it again.',
  Changed: 'The document was changed or deleted while it was being moved.',
  NotWhole: 'The file in the bucket is not the one this document describes, so it was not moved.',
  Unexpected: 'Something went wrong while the file was being moved. The server log says what.',
} as const;

/** A move that cannot go on, for a reason the owner can be told. */
class MoveStoppedError extends Error {}

/** Moves documents between buckets, outside any request. */
export interface DocumentMover {
  /**
   * Records a move and queues its work.
   *
   * @param id - The id the move's row will have.
   * @param record - Inserts the row.
   * @returns The row, once it is recorded. The bytes are copied after.
   */
  start(id: string, record: () => Promise<DocumentMove>): Promise<DocumentMove>;
  /** Finishes or undoes every move this process is not working on, as a restart leaves them. */
  recover(): Promise<void>;
  /** Resolves once nothing is queued or running. */
  idle(): Promise<void>;
  /** Abandons the work in hand, whose rows the next start recovers, and takes no more. */
  stop(): Promise<void>;
}

/** What a mover works on. */
export interface MoverDeps {
  db: DB;
  /** Every bucket's storage. */
  storage: StorageRegistry;
}

/** The two buckets of a move. */
interface MoveStorages {
  from: Storage;
  to: Storage;
}

/** Counts and hashes the bytes of a copy as they pass. */
interface CopyMeter {
  stream: Transform;
  /** How many bytes have passed. */
  bytes: () => number;
  /** The SHA-256 of what passed, in hex. Read once, after the copy. */
  sha256: () => string;
}

/**
 * Builds the meter a copy's bytes are piped through.
 *
 * @param onBytes - Told the running total as each chunk passes.
 * @returns The meter.
 */
function createCopyMeter(onBytes: (total: number) => void): CopyMeter {
  const hash = createHash(SHA256);
  let total = 0;
  const stream = new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      total += chunk.length;
      hash.update(chunk);
      onBytes(total);
      callback(null, chunk);
    },
  });
  return { stream, bytes: () => total, sha256: () => hash.digest(HEX) };
}

/**
 * Words a bucket's refusal for the owner.
 *
 * @param what - What the bucket refused, as a sentence without its full stop.
 * @param error - What the storage call threw.
 * @returns The error that stops the move.
 */
function refusedBy(what: string, error: unknown): MoveStoppedError {
  const { code } = describeStorageError(error);
  return new MoveStoppedError(`${what}${code === null ? '' : ` (${code})`}.`, { cause: error });
}

/**
 * Streams a document's object from one bucket to the other and checks that all of it arrived.
 *
 * @param move - The move, which names both keys.
 * @param document - The document being moved.
 * @param storages - The two buckets.
 * @param signal - Abandons the copy.
 * @param onBytes - Told the running total.
 * @returns The SHA-256 of the bytes, in hex.
 * @throws {@link MoveStoppedError} If either bucket refuses, or the bytes are not the document's.
 */
async function copyAcross(
  move: DocumentMove,
  document: Document,
  storages: MoveStorages,
  signal: AbortSignal,
  onBytes: (total: number) => void,
): Promise<string> {
  signal.throwIfAborted();
  const body = await storages.from.getStream(move.fromKey).catch((error: unknown) => {
    throw refusedBy('The file could not be read from its bucket', error);
  });
  const meter = createCopyMeter(onBytes);
  let readFailure: unknown = null;
  body.once('error', (error) => {
    readFailure = error;
  });
  // Its failure also fails the upload below, which reports it.
  const piped = pipeline(body, meter.stream).catch(() => undefined);
  try {
    await storages.to.uploadStream(move.toKey, meter.stream, {
      contentType: document.contentType,
      size: document.size,
      signal,
    });
  } catch (error) {
    throw readFailure === null
      ? refusedBy('The other bucket refused the file', error)
      : refusedBy('The file could not be read from its bucket', readFailure);
  } finally {
    meter.stream.destroy();
    await piped;
  }

  const sha256 = meter.sha256();
  const head = await storages.to.head(move.toKey).catch((error: unknown) => {
    throw refusedBy('The other bucket could not be checked for the file', error);
  });
  const isSameFile = document.sha256 === null || document.sha256 === sha256;
  const isWhole = meter.bytes() === document.size && head?.size === document.size;
  const isWrong = isSameFile === false || isWhole === false;
  if (isWrong) {
    throw new MoveStoppedError(MoveProblem.NotWhole);
  }
  return sha256;
}

/**
 * Builds the mover. Nothing runs until a move is started or `recover` is called.
 *
 * @param deps - The database and the storage registry.
 * @param [overrides] - Settings that differ from `MOVE_DEFAULTS`.
 * @returns The mover.
 */
export function createDocumentMover({ db, storage }: MoverDeps, overrides: Partial<MoveSettings> = {}): DocumentMover {
  const { maxConcurrent, progressIntervalMs } = { ...MOVE_DEFAULTS, ...overrides };
  // Every move this process is responsible for, from before its row exists. Recovery leaves these alone.
  const owned = new Set<string>();
  const queue: DocumentMove[] = [];
  const running = new Set<Promise<void>>();
  const aborter = new AbortController();

  /** Opens both buckets of a move. */
  const openBoth = async (move: DocumentMove): Promise<MoveStorages> => {
    try {
      const [from, to] = await Promise.all([storage.get(move.fromBucketId), storage.get(move.toBucketId)]);
      return { from, to };
    } catch (error) {
      throw error instanceof SecretUnreadableError ? new MoveStoppedError(SECRET_UNREADABLE_MESSAGE) : error;
    }
  };

  /** Moves a row on from a state, and answers it as it then is, or null when it was not in that state. */
  const advance = async (
    id: string,
    from: DocumentMoveState,
    change: Partial<DocumentMove>,
  ): Promise<DocumentMove | null> => {
    const [row] = await db
      .update(documentMoves)
      .set(change)
      .where(and(eq(documentMoves.id, id), eq(documentMoves.state, from)))
      .returning();
    return row ?? null;
  };

  /** Deletes the copy a move made, then tells the owner why it failed. A refused delete is tried again later. */
  const cleanUp = async (move: DocumentMove): Promise<void> => {
    try {
      const to = await storage.get(move.toBucketId);
      await to.delete([move.toKey]);
    } catch (error) {
      console.error(`[moves] ${move.id}: could not delete the copy at ${move.toKey}: ${errorMessage(error)}`);
      return;
    }
    const failed = await advance(move.id, DocumentMoveState.Cleaning, { state: DocumentMoveState.Failed });
    if (failed?.documentId === null) {
      // Nobody is left to read it.
      await db.delete(documentMoves).where(eq(documentMoves.id, move.id));
    }
  };

  /** Ends a move that never switched the document over. */
  const giveUp = async (move: DocumentMove, reason: string): Promise<void> => {
    const cleaning = await advance(move.id, DocumentMoveState.Copying, {
      state: DocumentMoveState.Cleaning,
      error: reason,
    });
    if (cleaning !== null) {
      await cleanUp(cleaning);
    }
  };

  /**
   * Points the document and its one version at the copy, in step with the move's state. Answers the move, or throws
   * having done nothing.
   */
  const switchOver = (move: DocumentMove, document: Document, sha256: string): Promise<DocumentMove> =>
    db.transaction(async (tx) => {
      const [claimed] = await tx
        .update(documentMoves)
        .set({ state: DocumentMoveState.Deleting, bytesCopied: document.size })
        .where(and(eq(documentMoves.id, move.id), eq(documentMoves.state, DocumentMoveState.Copying)))
        .returning();
      const switched = await tx
        .update(documents)
        .set({ bucketId: move.toBucketId, objectKey: move.toKey, sha256 })
        .where(
          and(
            eq(documents.id, document.id),
            eq(documents.userId, move.userId),
            eq(documents.bucketId, move.fromBucketId),
            eq(documents.objectKey, move.fromKey),
          ),
        )
        .returning({ id: documents.id });
      const versions = await tx
        .update(documentVersions)
        .set({ objectKey: move.toKey, sha256 })
        .where(eq(documentVersions.documentId, document.id))
        .returning({ id: documentVersions.id });
      const isChanged = claimed === undefined || switched.length === 0 || versions.length !== 1;
      if (isChanged) {
        throw new MoveStoppedError(MoveProblem.Changed);
      }
      return claimed;
    });

  /**
   * Points the document and its version back at the old object. Null when it is not at the copy any more, so there is
   * no going back.
   */
  const switchBack = (move: DocumentMove, reason: string): Promise<DocumentMove | null> =>
    db.transaction(async (tx) => {
      if (move.documentId === null) {
        return null;
      }
      const restored = await tx
        .update(documents)
        .set({ bucketId: move.fromBucketId, objectKey: move.fromKey })
        .where(
          and(
            eq(documents.id, move.documentId),
            eq(documents.bucketId, move.toBucketId),
            eq(documents.objectKey, move.toKey),
          ),
        )
        .returning({ id: documents.id });
      if (restored.length === 0) {
        return null;
      }
      await tx
        .update(documentVersions)
        .set({ objectKey: move.fromKey })
        .where(and(eq(documentVersions.documentId, move.documentId), eq(documentVersions.objectKey, move.toKey)));
      const [cleaning] = await tx
        .update(documentMoves)
        .set({ state: DocumentMoveState.Cleaning, error: reason })
        .where(and(eq(documentMoves.id, move.id), eq(documentMoves.state, DocumentMoveState.Deleting)))
        .returning();
      return cleaning ?? null;
    });

  /** Deletes the old object, which is what kills its share links. Refused, the move is undone. */
  const deleteOld = async (move: DocumentMove): Promise<void> => {
    try {
      const from = await storage.get(move.fromBucketId);
      await from.delete([move.fromKey]);
    } catch (error) {
      console.error(`[moves] ${move.id}: could not delete the old object at ${move.fromKey}: ${errorMessage(error)}`);
      const refusal = refusedBy('The bucket it was in refused to delete the file, so it was not moved', error);
      const cleaning = await switchBack(move, refusal.message);
      if (cleaning !== null) {
        await cleanUp(cleaning);
      }
      // Not at the copy any more: the delete is tried again later, since its links still work until it happens.
      return;
    }
    await db.delete(documentMoves).where(eq(documentMoves.id, move.id));
  };

  /** Writes how far a copy has got, at most once per interval and never two writes at a time. */
  const createProgress = (move: DocumentMove): ((total: number) => void) => {
    let writtenAt = Date.now();
    let isWriting = false;
    return (total) => {
      const isDue = isWriting === false && Date.now() - writtenAt >= progressIntervalMs;
      if (isDue === false) {
        return;
      }
      isWriting = true;
      void advance(move.id, DocumentMoveState.Copying, { bytesCopied: total })
        .catch((error: unknown) => console.warn(`[moves] ${move.id}: progress not saved: ${errorMessage(error)}`))
        .finally(() => {
          isWriting = false;
          writtenAt = Date.now();
        });
    };
  };

  /** Copies a move's bytes and switches its document over. */
  const copyAndSwitch = async (move: DocumentMove): Promise<DocumentMove> => {
    if (move.documentId === null) {
      throw new MoveStoppedError(MoveProblem.Changed);
    }
    const [document] = await db.select().from(documents).where(eq(documents.id, move.documentId));
    if (document === undefined) {
      throw new MoveStoppedError(MoveProblem.Changed);
    }
    const storages = await openBoth(move);
    const sha256 = await copyAcross(move, document, storages, aborter.signal, createProgress(move));
    try {
      return await switchOver(move, document, sha256);
    } catch (error) {
      // Here rather than through the row, which is gone when its bucket was removed meanwhile.
      await storages.to.delete([move.toKey]).catch(() => undefined);
      throw error;
    }
  };

  /** Does one move from start to finish. Never throws. */
  const work = async (move: DocumentMove): Promise<void> => {
    try {
      let switched: DocumentMove;
      try {
        switched = await copyAndSwitch(move);
      } catch (error) {
        if (aborter.signal.aborted) {
          // The row stays as it is: the next start recovers it.
          return;
        }
        console.error(`[moves] ${move.id} stopped: ${errorMessage(error)}`);
        await giveUp(move, error instanceof MoveStoppedError ? error.message : MoveProblem.Unexpected);
        return;
      }
      await deleteOld(switched);
    } catch (error) {
      // What is left is in the row, which recovery picks up.
      console.error(`[moves] ${move.id} could not be finished: ${errorMessage(error)}`);
    }
  };

  /** Starts queued moves while there is room. */
  const pump = (): void => {
    while (running.size < maxConcurrent && aborter.signal.aborted === false) {
      const move = queue.shift();
      if (move === undefined) {
        return;
      }
      const job: Promise<void> = work(move).finally(() => {
        owned.delete(move.id);
        running.delete(job);
        pump();
      });
      running.add(job);
    }
  };

  const idle = async (): Promise<void> => {
    while (running.size > 0) {
      await Promise.all(running);
    }
  };

  /** What recovery does with a move, by the state it was left in. */
  const recoverFrom: Readonly<Record<DocumentMoveState, (move: DocumentMove) => Promise<void>>> = {
    [DocumentMoveState.Copying]: (move) => giveUp(move, MoveProblem.Interrupted),
    [DocumentMoveState.Cleaning]: cleanUp,
    [DocumentMoveState.Deleting]: deleteOld,
    [DocumentMoveState.Failed]: () => Promise.resolve(),
  };

  return {
    async start(id, record) {
      owned.add(id);
      try {
        const move = await record();
        queue.push(move);
        pump();
        return move;
      } catch (error) {
        owned.delete(id);
        throw error;
      }
    },

    async recover() {
      const unfinished = await db.select().from(documentMoves).where(ne(documentMoves.state, DocumentMoveState.Failed));
      const abandoned = unfinished.filter((move) => owned.has(move.id) === false);
      // One at a time: this is housekeeping beside the app's own requests.
      for (const move of abandoned) {
        owned.add(move.id);
        try {
          await recoverFrom[move.state](move);
        } catch (error) {
          console.error(`[moves] ${move.id} could not be recovered: ${errorMessage(error)}`);
        } finally {
          owned.delete(move.id);
        }
      }
    },

    idle,

    async stop() {
      aborter.abort(new Error('The server is stopping.'));
      queue.length = 0;
      await idle();
    },
  };
}

/** A running recovery timer. */
export interface MoveRecovery {
  /** Stops it. */
  stop(): void;
}

/**
 * Recovers moves now and every `recoverIntervalMinutes`, until stopped. Only index.ts starts one.
 *
 * @param mover - The mover.
 * @param [overrides] - Settings that differ from `MOVE_DEFAULTS`.
 * @returns The running timer.
 */
export function startMoveRecovery(mover: DocumentMover, overrides: Partial<MoveSettings> = {}): MoveRecovery {
  const { recoverIntervalMinutes } = { ...MOVE_DEFAULTS, ...overrides };
  const tick = (): void => {
    mover.recover().catch((error: unknown) => console.error(`[moves] recovery failed: ${errorMessage(error)}`));
  };
  tick();
  const timer = setInterval(tick, recoverIntervalMinutes * SECONDS_PER_MINUTE * MS_PER_SECOND);
  // The timer alone never keeps the process alive.
  timer.unref();
  return {
    stop() {
      clearInterval(timer);
    },
  };
}
