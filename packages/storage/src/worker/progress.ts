// What the storage worker is doing now, in shared memory. A native SQLite call blocks the worker thread, so it cannot
// answer a question about itself; the service reads these cells when a command misses its deadline. Node-safe.

/**
 * `execute` covers everything outside `writeTransaction`: reads, the whole of `open`, and the write of a journal read
 * that creates a trip's missing logical revision. `begin` starts the transaction, `statements` runs its body, and
 * `commit` flushes the WAL and, when it is due, checkpoints it into the database file. `answered` means the worker
 * finished the command and is free.
 */
const PHASES = ['answered', 'execute', 'begin', 'statements', 'commit'] as const;
export type WorkerPhase = typeof PHASES[number];
/** `not-received`: the worker thread has not taken the request yet; `phaseMs` then counts from its previous answer. */
export interface WorkerActivity {phase: WorkerPhase | 'not-received'; phaseMs: number}

const REQUEST = 0, PHASE = 1, SINCE = 2;

export class WorkerProgress {
  readonly #cells: BigInt64Array;
  /** The service creates the buffer and hands it to the worker in its workerData. */
  constructor(readonly buffer: SharedArrayBuffer = new SharedArrayBuffer(3 * BigInt64Array.BYTES_PER_ELEMENT)) {
    this.#cells = new BigInt64Array(buffer);
  }
  receive(request: number): void {
    this.enter('execute');
    Atomics.store(this.#cells, REQUEST, BigInt(request));
  }
  enter(phase: WorkerPhase): void {
    // hrtime is one clock for every thread of the process; performance.now() starts at zero in each worker.
    Atomics.store(this.#cells, SINCE, process.hrtime.bigint());
    Atomics.store(this.#cells, PHASE, BigInt(PHASES.indexOf(phase)));
  }
  /** The service's view of `request`, the only one in flight. */
  activity(request: number): WorkerActivity {
    const since = Atomics.load(this.#cells, SINCE);
    const phase = Atomics.load(this.#cells, REQUEST) === BigInt(request) ? PHASES[Number(Atomics.load(this.#cells, PHASE))] : 'not-received';
    return {phase, phaseMs: since === 0n ? 0 : Math.round(Number(process.hrtime.bigint() - since) / 1e6)};
  }
}

let current: WorkerProgress | undefined;
/** Worker thread only: the progress that the write transactions of this thread report to. */
export function reportProgress(progress: WorkerProgress | undefined): void { current = progress; }

interface TransactionSource {readonly inTransaction: boolean; transaction<T>(body: () => T): {immediate(): T}}
/** Runs `body` in one BEGIN IMMEDIATE transaction and reports its begin, statements and commit phases. */
export function writeTransaction<T>(db: TransactionSource, body: () => T): T {
  // A nested transaction is a savepoint: it takes no lock and flushes nothing, so the outer one keeps reporting.
  if (db.inTransaction) return db.transaction(body).immediate();
  current?.enter('begin');
  const result = db.transaction(() => {
    current?.enter('statements');
    const value = body();
    current?.enter('commit');
    return value;
  }).immediate();
  current?.enter('execute');
  return result;
}
