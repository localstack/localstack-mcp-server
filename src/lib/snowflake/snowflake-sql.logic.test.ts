import { connectionAddArgs, noCurrentDatabaseHint } from "./snowflake-sql.logic";

describe("connectionAddArgs", () => {
  test("sets the credentials, host and port, and no session context", () => {
    const args = connectionAddArgs({ name: "localstack", host: "sf.example", port: "4566" });

    expect(args).toEqual([
      "connection",
      "add",
      "--connection-name",
      "localstack",
      "--user",
      "test",
      "--password",
      "test",
      "--account",
      "test",
      "--port",
      "4566",
      "--host",
      "sf.example",
      "--no-interactive",
    ]);
    // New sessions start with no current database, schema, warehouse or role, as in Snowflake.
    for (const flag of ["--role", "--warehouse", "--database", "--schema"]) {
      expect(args).not.toContain(flag);
    }
  });
});

describe("noCurrentDatabaseHint", () => {
  test("hints on 090105: the session has no current database", () => {
    const hint = noCurrentDatabaseHint(
      "090105 (22000): Cannot perform CREATE TABLE. This session does not have a current database. Call 'USE DATABASE', or use a qualified name."
    );
    expect(hint).toMatch(/CREATE DATABASE/);
    expect(hint).toMatch(/`database`/);
    expect(hint).toMatch(/fully qualified/i);
  });

  test("hints on 002003 for a missing database or schema", () => {
    expect(
      noCurrentDatabaseHint(
        "002003 (02000): SQL compilation error:\nDatabase 'TEST' does not exist or not authorized."
      )
    ).toMatch(/CREATE DATABASE/);
    expect(
      noCurrentDatabaseHint(
        "002003 (02000): SQL compilation error:\nSchema 'DEMO_DB.RAW' does not exist or not authorized."
      )
    ).toMatch(/CREATE DATABASE/);
  });

  test("gives no hint on 002003 for a missing table: the database is not the problem", () => {
    expect(
      noCurrentDatabaseHint(
        "002003 (42S02): SQL compilation error:\nTable 'CUSTOMERS' does not exist or not authorized."
      )
    ).toBeUndefined();
  });

  test("gives no hint on other errors", () => {
    expect(
      noCurrentDatabaseHint("001003 (42000): SQL compilation error: syntax error")
    ).toBeUndefined();
    expect(noCurrentDatabaseHint("")).toBeUndefined();
  });
});
