// Types for the two test-only imports. The project types itself with the Workers types alone,
// which clash with @types/node, so only the slice of node:sqlite the tests call is declared here.

declare module 'node:sqlite' {
  type SqliteValue = null | number | bigint | string | Uint8Array

  interface StatementSync {
    all(...parameters: SqliteValue[]): Record<string, SqliteValue>[]
    run(...parameters: SqliteValue[]): unknown
  }

  export class DatabaseSync {
    constructor(path: string)
    exec(sql: string): void
    prepare(sql: string): StatementSync
  }
}

// Vite (and so Vitest) imports a file's text with the ?raw suffix.
declare module '*.sql?raw' {
  const text: string
  export default text
}
