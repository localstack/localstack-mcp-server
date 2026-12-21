// Handler tests for the deployer's CloudFormation actions, which run the AWS CLI through
// `lstk aws`. The spawned process (runCommand, answered by a fake lstk/aws pair), the gateway
// health probe and PostHog are mocked at the module boundary; analytics and the preflights run
// for real.
import path from "path";
import fs from "fs";
import os from "os";
import { z } from "zod";
import localstackDeployer, { schema } from "../tools/localstack-deployer";
import { runCommand } from "../core/command-runner";
import { getGatewayHealth } from "../lib/localstack/localstack.utils";
import { resetLstkAwsDependencyCheck } from "../lib/aws/lstk-aws";
import { fakeCli, failed, isError, lstkAwsCalls, ok, text } from "./lstk-aws-fakes";

const mockCapture = jest.fn();
jest.mock("posthog-node", () => ({
  PostHog: jest.fn().mockImplementation(() => ({
    capture: mockCapture,
    flush: jest.fn().mockResolvedValue(undefined),
    shutdown: jest.fn().mockResolvedValue(undefined),
  })),
}));
jest.mock("../lib/localstack/localstack.utils", () => ({
  ...jest.requireActual("../lib/localstack/localstack.utils"),
  getGatewayHealth: jest.fn(),
}));
jest.mock("../core/command-runner", () => ({
  ...jest.requireActual("../core/command-runner"),
  runCommand: jest.fn(),
}));

const mockedRun = jest.mocked(runCommand);
const mockedHealth = jest.mocked(getGatewayHealth);

// The deployer's other parameters, which the CloudFormation actions ignore.
const deployerDefaults = {
  projectType: "auto" as const,
  directory: undefined,
  unsupported: undefined,
  variables: undefined,
  stackName: undefined,
  templatePath: undefined,
  s3Bucket: undefined,
  resolveS3: undefined,
  saveParams: undefined,
};

describe("localstack-deployer CloudFormation actions", () => {
  const template = path.resolve(__dirname, "../../data/sample-cloudformation/template.yaml");

  beforeEach(() => {
    jest.clearAllMocks();
    resetLstkAwsDependencyCheck();
    delete process.env.MCP_ANALYTICS_DISABLED;
    process.env.LOCALSTACK_AUTH_TOKEN = "ls-test-token";
    mockedHealth.mockResolvedValue({ reachable: true, ready: true } as any);
  });

  const createStack = () =>
    localstackDeployer({
      ...deployerDefaults,
      action: "create-stack",
      stackName: "s",
      directory: path.relative(process.cwd(), path.dirname(template)),
    });
  const deleteStack = () =>
    localstackDeployer({ ...deployerDefaults, action: "delete-stack", stackName: "s" });

  test("create-stack hands the AWS CLI the template file by absolute path", async () => {
    fakeCli(ok('{"StackId": "arn:aws:cloudformation:us-east-1:000000000000:stack/s/1"}'));

    const result = await localstackDeployer({
      ...deployerDefaults,
      action: "create-stack",
      stackName: "s",
      directory: path.relative(process.cwd(), path.dirname(template)),
    });

    expect(isError(result)).toBeFalsy();
    expect(text(result)).toContain("StackId");
    expect(lstkAwsCalls()[0][1]).toEqual([
      "aws",
      "cloudformation",
      "create-stack",
      "--stack-name",
      "s",
      "--template-body",
      `file://${template}`,
    ]);
  });

  test("delete-stack reports the AWS CLI's error", async () => {
    fakeCli(failed("", "An error occurred (ValidationError): Stack s does not exist"));

    const result = await localstackDeployer({
      ...deployerDefaults,
      action: "delete-stack",
      stackName: "s",
    });

    expect(isError(result)).toBe(true);
    expect(text(result)).toContain("CloudFormation delete-stack failed");
    expect(text(result)).toContain("Stack s does not exist");
    expect(lstkAwsCalls()[0][1]).toEqual([
      "aws",
      "cloudformation",
      "delete-stack",
      "--stack-name",
      "s",
    ]);
  });

  test.each([
    "--endpoint-url=https://cloudformation.us-east-1.amazonaws.com",
    "my_stack",
    "1stack",
  ])("refuses a stack name that is not one, without running the CLI: %s", async (stackName) => {
    fakeCli(ok());

    const result = await localstackDeployer({
      ...deployerDefaults,
      action: "delete-stack",
      stackName,
    });

    expect(text(result)).toContain("Invalid Stack Name");
    expect(lstkAwsCalls()).toHaveLength(0);
  });

  // A valid name, but lstk would read it as a help request and skip its endpoint handling.
  test.each(["help"])("refuses the stack name '%s', without running the CLI", async (stackName) => {
    fakeCli(ok());

    const result = await localstackDeployer({
      ...deployerDefaults,
      action: "delete-stack",
      stackName,
    });

    expect(isError(result)).toBe(true);
    expect(text(result)).toContain("lstk reads it as a request for the AWS CLI's help");
    expect(lstkAwsCalls()).toHaveLength(0);
  });

  test("create-stack reports the AWS CLI's error", async () => {
    fakeCli(failed("", "An error occurred (ValidationError): Template format error"));

    const result = await createStack();

    expect(isError(result)).toBe(true);
    expect(text(result)).toContain("CloudFormation create-stack failed");
    expect(text(result)).toContain("Template format error");
  });

  test.each(["create-stack", "delete-stack"] as const)(
    "%s without stackName is rejected before anything runs",
    async (action) => {
      fakeCli(ok());

      const result = await localstackDeployer({ ...deployerDefaults, action });

      expect(isError(result)).toBe(true);
      expect(text(result)).toContain("stackName");
      expect(mockedRun).not.toHaveBeenCalled();
    }
  );

  test("the auth token reaches neither the CLI's environment, the responses nor analytics", async () => {
    const secret = "ls-FAKE-server-token-0123456789";
    process.env.LOCALSTACK_AUTH_TOKEN = secret;
    fakeCli(ok("{}"));

    const created = await createStack();
    const deleted = await deleteStack();

    expect(isError(created)).toBeFalsy();
    expect(isError(deleted)).toBeFalsy();
    expect(lstkAwsCalls()).toHaveLength(2);
    expect(JSON.stringify(mockedRun.mock.calls)).not.toContain(secret);
    expect(JSON.stringify([created, deleted])).not.toContain(secret);
    expect(mockCapture).toHaveBeenCalled();
    expect(JSON.stringify(mockCapture.mock.calls)).not.toContain(secret);
  });
});

// `lstk --json deploy detect` answers, as lstk 1.5.0, 2.0.0 and 2.1.3 print them.
const detectJson = (data: unknown) =>
  JSON.stringify({
    schemaVersion: 1,
    command: "deploy detect",
    status: "ok",
    data,
    warnings: [],
    error: null,
  });
const support = (extra: Record<string, unknown> = {}) => ({
  applicable: true,
  tools: ["sam"],
  analyzed: 4,
  supported: 4,
  unsupported: 0,
  noLicense: 0,
  licenseChecked: true,
  modules: { analyzed: 1, notAnalyzed: [] },
  ...extra,
});
const SAM_STACK = detectJson({
  tools: ["sam"],
  matches: [{ tool: "sam", path: ".", template: "stack.yaml" }],
  support: support({ supported: 1, unsupported: 3 }),
});
const SAM_FLAGGED = detectJson({
  tools: ["sam"],
  matches: [{ tool: "sam", path: ".", template: "template.yaml" }],
  support: support({
    supported: 1,
    unsupported: 3,
    resources: [
      {
        tool: "sam",
        address: "G",
        type: "AWS::GameLift::Fleet",
        file: "template.yaml",
        line: 6,
        status: "unsupported",
      },
    ],
  }),
});
const TERRAFORM = detectJson({
  tools: ["terraform"],
  matches: [{ tool: "terraform", path: "." }],
  support: support({ tools: ["terraform"], analyzed: 2, supported: 2 }),
});
const MIXED = detectJson({
  tools: ["terraform", "sam"],
  matches: [
    { tool: "terraform", path: "." },
    { tool: "sam", path: ".", template: "template.yaml" },
  ],
  support: support(),
});
const NONE = detectJson({
  tools: [],
  matches: [],
  support: support({
    applicable: false,
    reason: "Support analysis found no IaC at the top level of this directory",
    tools: [],
    analyzed: 0,
    supported: 0,
    licenseChecked: false,
  }),
});
const lstkError = (code: string, message: string, actions: unknown[] = []) =>
  JSON.stringify({
    schemaVersion: 1,
    command: "deploy detect",
    status: "error",
    data: null,
    warnings: [],
    error: { code, category: "X", message, retryable: false, actions },
  });

describe("localstack-deployer detect", () => {
  let dir: string;
  const TOKEN = "ls-FAKE-detect-token-0123456789";

  /** Answers `lstk … deploy detect …` with `detect`, every other command with success */
  function fakeLstk(detect: Partial<import("../core/command-runner").CommandResult>) {
    mockedRun.mockImplementation(async (_command, args) => {
      if (args.includes("detect")) return { stdout: "", stderr: "", exitCode: 0, ...detect };
      return ok("v1.0.0");
    });
  }
  const detectCalls = () => mockedRun.mock.calls.filter(([, args]) => args.includes("detect"));
  const callsOf = (sub: string) =>
    mockedRun.mock.calls.filter(([command, args]) => command === "lstk" && args[0] === sub);

  beforeEach(() => {
    jest.clearAllMocks();
    delete process.env.MCP_ANALYTICS_DISABLED;
    delete process.env.AWS_ENDPOINT_URL;
    delete process.env.LOCALSTACK_HOSTNAME;
    delete process.env.LOCALSTACK_PORT;
    process.env.LOCALSTACK_AUTH_TOKEN = TOKEN;
    mockedHealth.mockResolvedValue({ reachable: true, ready: true } as any);
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "ls-mcp-detect-"));
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  const detect = (extra: Record<string, unknown> = {}) =>
    localstackDeployer({ ...deployerDefaults, action: "detect", directory: dir, ...extra } as any);
  const deploy = (extra: Record<string, unknown> = {}) =>
    localstackDeployer({ ...deployerDefaults, action: "deploy", directory: dir, ...extra } as any);

  test("runs lstk deploy detect in the directory and reports what it found", async () => {
    fakeLstk({ stdout: TERRAFORM });

    const result = await detect();

    expect(isError(result)).toBeFalsy();
    expect(text(result)).toContain(`**Ran:** \`lstk deploy detect --dir ${dir}\``);
    expect(text(result)).toContain("- Terraform");
    expect(detectCalls()).toHaveLength(1);
    const [command, args, options] = detectCalls()[0];
    expect(command).toBe("lstk");
    expect(args).toEqual(["--json", "--non-interactive", "deploy", "detect", "--dir", dir]);
    expect(options?.cwd).toBe(dir);
  });

  test("with unsupported: true lists the flagged resources", async () => {
    fakeLstk({ stdout: SAM_FLAGGED });

    const result = await detect({ unsupported: true });

    expect(isError(result)).toBeFalsy();
    expect(detectCalls()[0][1]).toEqual([
      "--json",
      "--non-interactive",
      "deploy",
      "detect",
      "--dir",
      dir,
      "--unsupported",
    ]);
    expect(text(result)).toContain("| G | AWS::GameLift::Fleet | unsupported | template.yaml:6 |");
  });

  test("passes the emulator as LSTK_ENDPOINT_URL and no AWS_* variable, whatever the shell holds", async () => {
    process.env.AWS_ENDPOINT_URL = "https://real-aws.example.com";
    process.env.AWS_SECRET_ACCESS_KEY = "real-secret";
    fakeLstk({ stdout: TERRAFORM });

    await detect();

    const env = detectCalls()[0][2]?.env ?? {};
    expect(env.LSTK_ENDPOINT_URL).toBe("http://localhost.localstack.cloud:4566");
    expect(env.LOCALSTACK_AUTH_TOKEN).toBe(TOKEN);
    expect(Object.keys(env).filter((k) => k.startsWith("AWS_"))).toEqual([]);
    expect(env.PATH).toBe(process.env.PATH);
    delete process.env.AWS_SECRET_ACCESS_KEY;
  });

  test("passes the proxy, CA and config variables lstk needs on a corporate network, and nothing else", async () => {
    const shell = {
      HTTPS_PROXY: "http://proxy.corp.example:3128",
      https_proxy: "http://proxy.corp.example:3128",
      NO_PROXY: "localhost,.localstack.cloud",
      SSL_CERT_FILE: "/etc/corp/ca.pem",
      NODE_EXTRA_CA_CERTS: "/etc/corp/ca.pem",
      XDG_CONFIG_HOME: "/home/dev/.cfg",
      GITHUB_TOKEN: "ghp_FAKE0123456789",
      OPENROUTER_API_KEY: "sk-or-FAKE",
    };
    Object.assign(process.env, shell);
    try {
      fakeLstk({ stdout: TERRAFORM });

      await detect();

      const env = detectCalls()[0][2]?.env ?? {};
      for (const name of [
        "HTTPS_PROXY",
        "https_proxy",
        "NO_PROXY",
        "SSL_CERT_FILE",
        "NODE_EXTRA_CA_CERTS",
        "XDG_CONFIG_HOME",
      ]) {
        expect(env[name]).toBe(shell[name as keyof typeof shell]);
      }
      expect(env.GITHUB_TOKEN).toBeUndefined();
      expect(env.OPENROUTER_API_KEY).toBeUndefined();
    } finally {
      for (const name of Object.keys(shell)) delete process.env[name];
    }
  });

  test("reports lstk's error and the commands it suggests", async () => {
    fakeLstk({
      stdout: lstkError("AUTH_REQUIRED", "Authentication required to run lstk deploy detect", [
        { id: "login", command: "lstk login" },
      ]),
    });

    const result = await detect();

    expect(isError(result)).toBe(true);
    expect(text(result)).toContain("lstk deploy detect failed (AUTH\\_REQUIRED)");
    expect(text(result)).toContain("- `lstk login`");
  });

  test("reports a missing lstk with how to install it", async () => {
    mockedRun.mockResolvedValue({
      stdout: "",
      stderr: "",
      exitCode: null,
      error: new Error("spawn lstk ENOENT"),
    });

    const result = await detect();

    expect(isError(result)).toBe(true);
    expect(text(result)).toContain("Dependency Not Available");
    expect(text(result)).toContain("npm install -g @localstack/lstk");
  });

  test("reports a missing directory without running lstk", async () => {
    fakeLstk({ stdout: TERRAFORM });

    const result = await detect({ directory: path.join(dir, "nope") });

    expect(isError(result)).toBe(true);
    expect(text(result)).toContain("Project Directory Not Found");
    expect(mockedRun).not.toHaveBeenCalled();
  });

  test.each([
    ["on the host", false],
    ["in the Docker image", true],
  ])("keeps a hostile directory path inside its code span %s", async (_where, inDocker) => {
    const hostile = path.join(dir, "a` # injected\n| x | y |\n```");
    const existsSync = fs.existsSync;
    const spy = jest
      .spyOn(fs, "existsSync")
      .mockImplementation((p) => (p === "/.dockerenv" ? inDocker : existsSync(p)));
    try {
      const result = await detect({ directory: hostile });

      expect(isError(result)).toBe(true);
      const body = text(result);
      // codeSpan puts the newlines on one line, inside a span of longer backtick runs
      const flat = path.resolve(hostile).replace(/\n/g, " ");
      expect(body).toContain(`\`\`\`\` ${flat} \`\`\`\``);
      if (inDocker) expect(body).toContain(`\`\`\`\` -v ${flat}:${flat} \`\`\`\``);
      expect(body.split("\n").some((line) => /^(#|\||```)/.test(line))).toBe(false);
    } finally {
      spy.mockRestore();
    }
  });

  test("requires a directory", async () => {
    const result = await detect({ directory: undefined });
    expect(isError(result)).toBe(true);
    expect(text(result)).toContain("'directory' is required for action 'detect'");
  });

  test.each([
    ["variables", { variables: { a: "b" } }],
    ["stackName", { stackName: "s" }],
    ["projectType", { projectType: "cdk" }],
  ])("rejects %s, which detect does not take", async (name, extra) => {
    const result = await detect(extra);
    expect(isError(result)).toBe(true);
    expect(text(result)).toContain(`'${name}'`);
    expect(mockedRun).not.toHaveBeenCalled();
  });

  test("rejects unsupported with another action", async () => {
    const result = await deploy({ unsupported: true });
    expect(isError(result)).toBe(true);
    expect(text(result)).toContain("applies only to action 'detect'");
    expect(mockedRun).not.toHaveBeenCalled();
  });

  test("requires the auth token", async () => {
    delete process.env.LOCALSTACK_AUTH_TOKEN;
    const result = await detect();
    expect(isError(result)).toBe(true);
    expect(text(result)).toContain("Auth Token Required");
    expect(mockedRun).not.toHaveBeenCalled();
  });

  test("requires LocalStack to be running", async () => {
    mockedHealth.mockResolvedValue({ reachable: false, ready: false } as any);
    const result = await detect();
    expect(isError(result)).toBe(true);
    expect(text(result)).toContain("LocalStack Not Running");
    expect(mockedRun).not.toHaveBeenCalled();
  });

  test("the schema rejects an unknown action and a non-boolean unsupported", () => {
    const parse = (value: unknown) => z.object(schema).safeParse(value).success;
    expect(parse({ action: "detect", directory: "/p", unsupported: true })).toBe(true);
    expect(parse({ action: "scan", directory: "/p" })).toBe(false);
    expect(parse({ action: "detect", directory: "/p", unsupported: "yes" })).toBe(false);
  });

  test("keeps the auth token out of the response, errors and analytics", async () => {
    fakeLstk({
      stdout: "",
      stderr: `token ${TOKEN} rejected`,
      exitCode: 1,
      error: new Error("Command failed"),
    });

    const failedResult = await detect();
    fakeLstk({ stdout: TERRAFORM });
    const okResult = await detect({ unsupported: true });

    expect(isError(failedResult)).toBe(true);
    expect(text(failedResult)).toContain("[REDACTED]");
    expect(JSON.stringify([failedResult, okResult])).not.toContain(TOKEN);
    expect(mockCapture).toHaveBeenCalled();
    expect(JSON.stringify(mockCapture.mock.calls)).not.toContain(TOKEN);
  });

  describe("deploy with projectType auto", () => {
    test("deploys a plain CloudFormation template through SAM with lstk's template, not CDK", async () => {
      fakeLstk({ stdout: SAM_STACK });

      const result = await deploy();

      expect(isError(result)).toBeFalsy();
      expect(callsOf("cdk")).toHaveLength(0);
      const [build, samDeploy] = callsOf("sam");
      expect(build[1]).toEqual(["sam", "build", "--cached", "--template-file", "stack.yaml"]);
      expect(build[2]?.cwd).toBe(dir);
      // `sam deploy` takes the template the build wrote, with the functions' dependencies, not the
      // source template.
      expect(samDeploy[1]).toContain("deploy");
      expect(samDeploy[1]).not.toContain("--template-file");
    });

    test("a template_file in samconfig.toml wins over the template lstk found", async () => {
      fs.writeFileSync(
        path.join(dir, "samconfig.toml"),
        'version = 0.1\n[default.global.parameters]\ntemplate_file = "infra/main.yaml"\n'
      );
      fakeLstk({ stdout: SAM_STACK });

      await deploy();

      const [build, samDeploy] = callsOf("sam");
      expect(build[1]).toEqual(["sam", "build", "--cached", "--template-file", "infra/main.yaml"]);
      expect(samDeploy[1]).not.toContain("--template-file");
    });

    test("an explicit templatePath wins over the template lstk found", async () => {
      fakeLstk({ stdout: SAM_STACK });

      await deploy({ templatePath: "other.yaml" });

      expect(callsOf("sam")[0][1]).toEqual([
        "sam",
        "build",
        "--cached",
        "--template-file",
        "other.yaml",
      ]);
    });

    test("lets SAM find its default template", async () => {
      fakeLstk({ stdout: SAM_FLAGGED });

      await deploy();

      expect(callsOf("sam")[0][1]).toEqual(["sam", "build", "--cached"]);
    });

    test("asks lstk for the flagged resources and lists them before the report", async () => {
      fakeLstk({ stdout: SAM_FLAGGED });

      const result = await deploy();

      expect(detectCalls()[0][1]).toContain("--unsupported");
      expect(text(result)).toContain(
        "found 3 resources not supported by LocalStack, out of 4 checked"
      );
      expect(text(result)).toContain(
        "| G | AWS::GameLift::Fleet | unsupported | template.yaml:6 |"
      );
      expect(text(result).indexOf("AWS::GameLift::Fleet")).toBeLessThan(
        text(result).indexOf("Building SAM Application")
      );
    });

    test("keeps the flagged resources when the deploy stops early", async () => {
      mockedRun.mockImplementation(async (command, args) => {
        if (args.includes("detect")) return ok(SAM_FLAGGED);
        if (command === "sam")
          return { stdout: "", stderr: "", exitCode: null, error: new Error("spawn sam ENOENT") };
        return ok("v1.0.0");
      });

      const result = await deploy();

      expect(isError(result)).toBe(true);
      expect(text(result)).toContain("Dependency Not Available");
      expect(text(result)).toContain(
        "| G | AWS::GameLift::Fleet | unsupported | template.yaml:6 |"
      );
    });

    test("an explicit projectType still reports the flagged resources", async () => {
      fakeLstk({ stdout: SAM_FLAGGED });

      const result = await deploy({ projectType: "sam" });

      expect(detectCalls()).toHaveLength(1);
      expect(text(result)).toContain("AWS::GameLift::Fleet");
    });

    test("deploys Terraform without a summary when nothing is flagged", async () => {
      fakeLstk({ stdout: TERRAFORM });

      const result = await deploy();

      expect(isError(result)).toBeFalsy();
      expect(callsOf("terraform")[0][1]).toEqual(["terraform", "init"]);
      expect(text(result)).not.toContain("lstk deploy detect found");
    });

    test("refuses to choose between several projects", async () => {
      fakeLstk({ stdout: MIXED });

      const result = await deploy();

      expect(isError(result)).toBe(true);
      expect(text(result)).toContain("Ambiguous Project Type");
      expect(text(result)).toContain("- Terraform");
      expect(text(result)).toContain("- SAM/CloudFormation, template `template.yaml`");
      expect(callsOf("terraform")).toHaveLength(0);
    });

    test("reports that no project was found, with lstk's reason", async () => {
      fakeLstk({ stdout: NONE });

      const result = await deploy();

      expect(isError(result)).toBe(true);
      expect(text(result)).toContain("No Infrastructure Project Found");
      expect(text(result)).toContain("no IaC at the top level");
    });

    test("an explicit projectType wins over detection, and a failed scan does not stop it", async () => {
      fakeLstk({ stdout: lstkError("IAC_FILE_NOT_FOUND", "cannot scan") });

      const result = await deploy({ projectType: "terraform" });

      expect(isError(result)).toBeFalsy();
      expect(callsOf("terraform")[0][1]).toEqual(["terraform", "init"]);
    });

    test("destroy with an explicit projectType does not scan", async () => {
      fakeLstk({ stdout: SAM_FLAGGED });

      await localstackDeployer({
        ...deployerDefaults,
        action: "destroy",
        projectType: "sam",
        directory: dir,
      } as any);

      expect(detectCalls()).toHaveLength(0);
    });

    test("destroy detects the project too, without the summary", async () => {
      fakeLstk({ stdout: SAM_FLAGGED });

      const result = await localstackDeployer({
        ...deployerDefaults,
        action: "destroy",
        directory: dir,
      } as any);

      expect(callsOf("sam")[0][1].slice(0, 2)).toEqual(["sam", "delete"]);
      expect(text(result)).not.toContain("lstk deploy detect found");
    });
  });
});
