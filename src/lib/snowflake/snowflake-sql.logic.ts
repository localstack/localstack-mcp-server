/**
 * Pure helpers for localstack-snowflake-client.
 *
 * Sessions on the Snowflake emulator start with no current database, schema, warehouse or
 * role, as in Snowflake, and v2026.12 creates no TEST database. The saved connection
 * therefore sets none of them, and the errors that follow from it carry a hint.
 */

export interface ConnectionTarget {
  name: string;
  host: string;
  port: string;
}

/** Arguments for `snow connection add`: credentials, host and port, and no session context. */
export function connectionAddArgs({ name, host, port }: ConnectionTarget): string[] {
  return [
    "connection",
    "add",
    "--connection-name",
    name,
    "--user",
    "test",
    "--password",
    "test",
    "--account",
    "test",
    "--port",
    port,
    "--host",
    host,
    "--no-interactive",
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
