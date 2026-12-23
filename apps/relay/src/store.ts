// What the relay keeps: the collected answers and the ledger of the collector (when each upstream request was made, what came of it and when the
// next one is allowed). Types only and runtime-neutral, so the handler can run on any fetch host; `store-sqlite.ts` is the implementation (one SQLite
// file, or ':memory:' in tests). All times are ms since the epoch, whole numbers.

/** one complete, checked 200 answer of a public API; never a request header, never a credential */
export interface StoredAnswer {
  contentType: string;
  body: Uint8Array;
  /** when the answer arrived, on the wall clock of that moment (it is not moved when the clock is set: a Horizons table covers the days around this very time) */
  storedAt: number;
}

/** What the handler may see. It can only read: no request reaches the ledger or the schedule. */
export interface RelayReader {
  /**
   * Cheap, it runs for every request of a visitor and never loads a body: when the stored answer arrived and its type (absent: there is none), the earliest time the
   * next request for it may be sent (0: not scheduled yet), and until when the lease of a collector lasts (0: nobody collects)
   */
  read(source: string, key: string): { storedAt?: number; contentType?: string; nextAt: number; leaseUntil: number };
  /** the whole answer, up to several MB: to be kept in memory as long as `storedAt` stays the same */
  load(key: string): StoredAnswer | undefined;
}

/** The one process that may collect; renewed while it runs, free again once it expired. */
export interface Lease {
  owner: string;
  expiresAt: number;
}

/** One scheduled request (a CelesTrak group, a Horizons target, ...). */
export interface JobRow {
  attemptAt: number;
  /** 0: never */
  successAt: number;
  /** not to be asked before this time */
  nextAt: number;
  /** failed attempts in a row */
  failures: number;
  error: string | null;
}

export interface SourceRow {
  /** the whole source is left alone until this time (after a failure) */
  heldUntil: number;
  /** a request is in flight, or the spacing after the last one is not over, until this time */
  busyUntil: number;
  /** which claim set `busyUntil` */
  claim: string;
  /** failures in a row, for the length of the next hold */
  failures: number;
  /** answers in a row that said "no" to one target only */
  refusals: number;
  error: string | null;
}

/** The operations inside one transaction. */
export interface LedgerTx {
  lease(): Lease | undefined;
  setLease(l: Lease): void;
  dropLease(owner: string): void;
  /** the latest wall-clock time a collector wrote, to notice a clock that went back */
  seenAt(): number;
  setSeenAt(t: number): void;
  jobs(source: string): Map<string, JobRow>;
  putJob(source: string, key: string, row: JobRow): void;
  source(id: string): SourceRow | undefined;
  putSource(id: string, row: SourceRow): void;
  /** the times of the requests sent after `after`, oldest first */
  attempts(source: string, after: number): number[];
  addAttempt(source: string, key: string, at: number): void;
  dropAttempts(before: number): void;
  putAnswer(key: string, a: StoredAnswer): void;
  /** when each stored answer arrived, by key */
  storedTimes(): Map<string, number>;
  /** moves every time of the ledger by `ms` (the clock was set): the waits that are left stay as long as they were */
  shift(ms: number): void;
}

export interface RelayStore extends RelayReader {
  /** Runs `fn` as one exclusive write transaction across processes: all of it is on disk when this returns, or it throws and nothing is. */
  transact<T>(fn: (tx: LedgerTx) => T): T;
  close(): void;
}
