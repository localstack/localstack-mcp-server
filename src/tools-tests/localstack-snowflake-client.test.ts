// Handler tests for localstack-snowflake-client. They live outside src/tools/ because xmcp
// registers every src/tools/*.ts as a tool. The spawned snow CLI (runCommand), the license
// endpoint (httpClient) and PostHog are mocked at the module boundary; analytics and the
// preflights run for real.
import localstackSnowflakeClient, { metadata } from "../tools/localstack-snowflake-client";
import { runCommand } from "../core/command-runner";
import { httpClient } from "../core/http-client";
import { ProFeature } from "../lib/localstack/license-checker";

jest.mock("posthog-node", () => ({
  PostHog: jest.fn().mockImplementation(() => ({
    capture: jest.fn(),
    flush: jest.fn().mockResolvedValue(undefined),
    shutdown: jest.fn().mockResolvedValue(undefined),
  })),
}));
jest.mock("../core/command-runner", () => ({
  ...jest.requireActual("../core/command-runner"),
  runCommand: jest.fn(),
}));
jest.mock("../core/http-client", () => ({
  ...jest.requireActual("../core/http-client"),
  httpClient: { request: jest.fn() },
}));

const mockedRun = jest.mocked(runCommand);
const mockedHttp = jest.mocked(httpClient.request);
const saved = { ...process.env };

type Reply = { stdout?: string; stderr?: string; exitCode?: number };
const reply = ({ stdout = "", stderr = "", exitCode = 0 }: Reply) =>
  ({ stdout, stderr, exitCode }) as any;

/** Answers the snow CLI: the version check, then `sql`. Any other subcommand is a failure. */
function fakeSnow(sql: Reply) {
  mockedRun.mockImplementation(async (_cmd: string, args: readonly string[] = []) => {
    if (args[0] === "--version") return reply({ stdout: "Snowflake CLI version: 3.34.0" });
    if (args[0] === "sql") return reply(sql);
    throw new Error(`unexpected snow call: ${args.join(" ")}`);
  });
}

/** The connection the tool passes on every call: no saved profile, no session context. */
const connection = (port = "4566") => [
  "--temporary-connection",
  "--account",
  "test",
  "--user",
  "test",
  "--password",
  "test",
  "--host",
  "snowflake.localhost.localstack.cloud",
  "--port",
  port,
];

const snowCalls = (sub: string) =>
  mockedRun.mock.calls.filter(([, args]) => (args ?? []).join(" ").startsWith(sub));
// The handler takes zod's inferred input; tests pass only the fields they need.
const call = (args: Record<string, unknown>) => localstackSnowflakeClient(args as any);
const text = (result: any) => result.content.map((c: any) => c.text).join("\n");

describe("localstack-snowflake-client", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    process.env = { ...saved, LOCALSTACK_AUTH_TOKEN: "ls-test-token" };
    delete process.env.LOCALSTACK_PORT;
    mockedHttp.mockResolvedValue({ available_plugins: [ProFeature.SNOWFLAKE] } as any);
  });

  afterAll(() => {
    process.env = saved;
  });

  test("the description says every call starts with no current database", () => {
    expect(metadata.description).toMatch(/no current database/i);
    expect(metadata.description).toMatch(/fully qualified/i);
  });

  test("passes the connection on every call, without saving or reading a profile", async () => {
    fakeSnow({ stdout: "+----+\n| 1 |\n+----+" });

    const result = await call({ action: "execute", query: "SELECT 1" });

    expect(result.isError).toBeFalsy();
    expect(snowCalls("connection")).toHaveLength(0);
    const [[, sqlArgs]] = snowCalls("sql");
    expect(sqlArgs).toEqual(["sql", ...connection(), "--query", "SELECT 1"]);
  });

  test("uses LOCALSTACK_PORT as it is at the time of the call", async () => {
    fakeSnow({ stdout: "ok" });

    process.env.LOCALSTACK_PORT = "4567";
    await call({ action: "execute", query: "SELECT 1" });
    process.env.LOCALSTACK_PORT = "4600";
    await call({ action: "execute", query: "SELECT 1" });

    const ports = snowCalls("sql").map(([, args]) => args![args!.indexOf("--port") + 1]);
    expect(ports).toEqual(["4567", "4600"]);
  });

  test("passes database and schema to snow sql when given", async () => {
    fakeSnow({ stdout: "ok" });

    await call({
      action: "execute",
      query: "CREATE TABLE t (id INT)",
      database: "demo_db",
      schema: "public",
    });

    const [[, sqlArgs]] = snowCalls("sql");
    expect(sqlArgs).toEqual([
      "sql",
      ...connection(),
      "--query",
      "CREATE TABLE t (id INT)",
      "--dbname",
      "demo_db",
      "--schemaname",
      "public",
    ]);
  });

  test("check-connection runs SELECT CURRENT_VERSION() over the same connection", async () => {
    fakeSnow({ stdout: "| CURRENT_VERSION() |\n| 9.1.0 |" });

    const result = await call({ action: "check-connection" });

    expect(result.isError).toBeFalsy();
    expect(text(result)).toContain("9.1.0");
    const [[, sqlArgs]] = snowCalls("sql");
    expect(sqlArgs).toEqual(["sql", ...connection(), "--query", "SELECT CURRENT_VERSION()"]);
  });

  test("check-connection reports a failed connection as an error", async () => {
    fakeSnow({
      stderr:
        "Could not connect to Snowflake. Reason: 250001: Could not connect to Snowflake backend",
      exitCode: 1,
    });

    const result = await call({ action: "check-connection" });

    expect(result.isError).toBe(true);
    expect(text(result)).toContain("250001");
  });

  test("turns 090105 (no current database) into a hint, as an error", async () => {
    fakeSnow({
      stderr:
        "090105 (22000): Cannot perform CREATE TABLE. This session does not have a current database. Call 'USE DATABASE', or use a qualified name.",
      exitCode: 1,
    });

    const result = await call({
      action: "execute",
      query: "CREATE TABLE t (id INT)",
    });

    expect(result.isError).toBe(true);
    expect(text(result)).toContain("090105");
    expect(text(result)).toMatch(/CREATE DATABASE/);
    expect(text(result)).toMatch(/fully qualified/i);
  });

  test("turns 002003 for a missing database into the same hint", async () => {
    fakeSnow({
      stderr:
        "002003 (02000): SQL compilation error:\nDatabase 'TEST' does not exist or not authorized.",
      exitCode: 1,
    });

    const result = await call({ action: "execute", query: "SHOW TABLES" });

    expect(result.isError).toBe(true);
    expect(text(result)).toMatch(/CREATE DATABASE/);
  });

  test("other SQL errors get no hint", async () => {
    fakeSnow({
      stderr:
        "002003 (42S02): SQL compilation error:\nTable 'CUSTOMERS' does not exist or not authorized.",
      exitCode: 1,
    });

    const result = await call({
      action: "execute",
      query: "SELECT * FROM demo_db.public.customers",
    });

    expect(result.isError).toBe(true);
    expect(text(result)).toContain("Table 'CUSTOMERS' does not exist");
    expect(text(result)).not.toMatch(/CREATE DATABASE/);
  });
});
