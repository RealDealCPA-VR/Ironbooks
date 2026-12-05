/**
 * One import at a time per company.
 *
 * The QuickBooks imports (IIF lists + transactions, CSV / Excel lists, open invoices and bills,
 * the General Ledger) are idempotent: each checks what the books already hold (source refs,
 * document tags, names) and only adds what is missing. That check and the writes are separate
 * steps — the IIF and list imports deliberately are not one big transaction, so a bad row stays
 * a row problem — and two runs of the same file at once (a double click on "Run Import", two
 * windows, a retry while the first is still posting) both passed the check before either wrote:
 * every open bill and IIF transaction came in twice.
 *
 * Running them one after the other restores the guarantee: the second run sees the first one's
 * work and adds nothing. The company file lives in one server process (embedded PGlite; in
 * multi-user mode every workstation talks to the host's server), so an in-process queue per
 * company is enough. It is kept on globalThis so every route bundle shares the same queue.
 *
 * The holder may take it again. The Conversion Assistant (conversion/run.ts) is one import made
 * of several (the lists IIF, the Trial Balance opening entry, the open invoices and bills), each
 * of which takes the lock itself. It takes the lock once around all of them, before it opens its
 * database transaction, and the imports inside then run straight away. Taking it step by step
 * instead, with the transaction already open, let another import slip in between two steps: that
 * import held the lock and waited for the database, the conversion held the database and waited
 * for the lock, and neither ever finished.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import type { ServiceContext } from './_base';

/** One turn at the lock. `active` goes false when it is given back. */
interface Hold {
  companyId: string;
  active: boolean;
}

interface LockState {
  /** Per company: settles when every import queued so far has finished. */
  queues: Map<string, Promise<void>>;
  /** The turns the code running now is inside of (it follows the awaits of the holder's `fn`). */
  holds: AsyncLocalStorage<Hold[]>;
}

// A key of its own: what an earlier version of this module left on globalThis (a dev server that
// reloads modules keeps it) has another shape.
const KEY = Symbol.for('ironbooks.importLock.v2');
const g = globalThis as Record<symbol, unknown>;
const state: LockState =
  (g[KEY] as LockState | undefined) ??
  ((g[KEY] = { queues: new Map<string, Promise<void>>(), holds: new AsyncLocalStorage<Hold[]>() }) as LockState);

/**
 * Run `fn` after every import already queued for this company has finished.
 *
 * Re-entrant for the holder: called from inside an `fn` that already has this company's turn, it
 * runs `fn` at once (waiting would be waiting for itself). Only while that turn lasts: work the
 * holder started and did not wait for queues like anyone else once the turn is over. The holder's
 * own nested imports are not serialised against each other, so run them one after the other.
 */
export async function withImportLock<T>(ctx: ServiceContext, fn: () => Promise<T>): Promise<T> {
  const key = ctx.companyId;
  const mine = state.holds.getStore() ?? [];
  if (mine.some((h) => h.active && h.companyId === key)) return fn();

  const before = state.queues.get(key) ?? Promise.resolve();
  let release!: () => void;
  const done = new Promise<void>((resolve) => (release = resolve));
  const tail = before.then(() => done);
  state.queues.set(key, tail);
  const hold: Hold = { companyId: key, active: false };
  try {
    await before;
    hold.active = true;
    return await state.holds.run([...mine, hold], fn);
  } finally {
    // Always, whatever `fn` threw: the next import in the queue must get its turn.
    hold.active = false;
    release();
    if (state.queues.get(key) === tail) state.queues.delete(key);
  }
}
