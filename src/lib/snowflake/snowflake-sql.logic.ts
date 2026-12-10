/**
 * Pure helpers for localstack-snowflake-client.
 *
 * The tool passes its connection to snow on every call (a temporary connection) instead of
 * saving a profile, so another profile of the same name, an old one with a session context,
 * or a changed LOCALSTACK_PORT cannot change where or how it connects. Sessions on the
 * Snowflake emulator start with no current database, schema, warehouse or role, as in
 * Snowflake, and v2026.12 creates no TEST database: the connection sets none of them, and the
 * errors that follow from it carry a hint.
 */

export interface ConnectionTarget {
  host: string;
  port: string;
}

/** snow's connection options for the emulator: credentials, host and port, no session context. */
export function temporaryConnectionArgs({ host, port }: ConnectionTarget): string[] {
  return [
    "--temporary-connection",
    "--account",
    "test",
    "--user",
    "test",
    "--password",
    "test",
    "--host",
    host,
    "--port",
    port,
  ];
}

export const NO_CURRENT_DATABASE_HINT =
  "Each call starts a new session with no current database or schema. Create the database " +
  "first (`CREATE DATABASE IF NOT EXISTS demo_db`), then pass `database` and `schema` " +
  "(for example `demo_db` and `public`), or use fully qualified names " +
  "(`demo_db.public.customers`).";

/** 090105: the session has no current database (an unqualified name was used). */
const NO_CURRENT_DATABASE = /\b090105\b/;
/** 002003 is any missing object; only a missing database or schema gets the hint. */
const MISSING_DATABASE_OR_SCHEMA = /\b002003\b[\s\S]*\b(?:Database|Schema) '[^']*' does not exist/i;

/** The hint for an error caused by having no current database, or undefined. */
export function noCurrentDatabaseHint(errorText: string): string | undefined {
  if (NO_CURRENT_DATABASE.test(errorText) || MISSING_DATABASE_OR_SCHEMA.test(errorText)) {
    return NO_CURRENT_DATABASE_HINT;
  }
  return undefined;
}
