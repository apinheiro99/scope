export type SqlParam = string | number | bigint | boolean | null | Uint8Array | Date | Record<string, unknown> | unknown[];

/** Minimal async persistence boundary shared by database implementations. */
export interface DbPort {
  query<T = Record<string, unknown>>(sql: string, params?: SqlParam[]): Promise<T[]>;
  exec(sql: string, params?: SqlParam[]): Promise<void>;
  transaction<T>(fn: (tx: DbPort) => Promise<T> | T): Promise<T>;
  close(): Promise<void>;
}
