import path from "path";
import { codeSpan, escapeText } from "../iam/iam-explain.logic";

/**
 * `lstk deploy detect` scans a workspace and reports which IaC tool deploys it and which of its
 * resources LocalStack does not support or the license does not include. lstk decides both; this
 * module only builds the command line, reads lstk's JSON and renders it.
 *
 * lstk documents no schema for this output. The types below are written from observed responses
 * of lstk 1.5.0, 2.0.0 and 2.1.3 (`lstk --json deploy detect`), which print the same envelope.
 */

export const DETECT_SCHEMA_VERSION = 1;

export type DetectTool = "terraform" | "cdk" | "sam";

export interface DetectMatch {
  tool: string;
  /** The project's directory, relative to the scanned one */
  path: string;
  /** For SAM/CloudFormation: the template lstk found, relative to `path` */
  template?: string;
}

export interface DetectResource {
  tool: string;
  address: string;
  type: string;
  file?: string;
  line?: number;
  /** For example `unsupported`; shown as sent */
  status: string;
}

export interface DetectSupport {
  applicable: boolean;
  /** Why no analysis ran, when `applicable` is false */
  reason?: string;
  tools: string[];
  analyzed: number;
  supported: number;
  unsupported: number;
  noLicense: number;
  /** False when lstk could not ask the emulator what the license includes */
  licenseChecked: boolean;
  modules?: {
    analyzed: number;
    notAnalyzed: Array<{ tool: string; address: string; source?: string }>;
  };
  /** Present only with `--unsupported` */
  resources?: DetectResource[];
}

export interface DetectData {
  tools: string[];
  matches: DetectMatch[];
  support?: DetectSupport;
}

export interface DetectErrorAction {
  id?: string;
  command?: string;
}

export type DetectOutcome =
  | { ok: true; data: DetectData }
  | { ok: false; code: string; message: string; actions: DetectErrorAction[] };

/** The arguments for `lstk`, in an array: nothing passes through a shell. */
export function buildDetectArgs(directory: string, unsupported: boolean): string[] {
  return [
    "--json",
    "--non-interactive",
    "deploy",
    "detect",
    "--dir",
    path.resolve(directory),
    ...(unsupported ? ["--unsupported"] : []),
  ];
}

/** The command as a user would type it, for the response (rule 2: say what ran). */
export function describeDetectCommand(directory: string, unsupported: boolean): string {
  return ["lstk", "deploy", "detect", "--dir", path.resolve(directory)]
    .concat(unsupported ? ["--unsupported"] : [])
    .join(" ");
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const fail = (code: string, message: string, actions: DetectErrorAction[] = []): DetectOutcome => ({
  ok: false,
  code,
  message,
  actions,
});

/**
 * Reads lstk's JSON envelope. lstk reports some errors with exit code 0 (`AUTH_REQUIRED`), so the
 * envelope's `status` decides, not the exit code.
 */
export function parseDetectOutput(stdout: string): DetectOutcome {
  let envelope: unknown;
  try {
    envelope = JSON.parse(stdout.trim());
  } catch {
    return fail("INVALID_OUTPUT", "lstk did not print the JSON this server expects.");
  }
  if (!isObject(envelope)) {
    return fail("INVALID_OUTPUT", "lstk did not print the JSON this server expects.");
  }
  if (envelope.schemaVersion !== DETECT_SCHEMA_VERSION) {
    return fail(
      "UNKNOWN_SCHEMA_VERSION",
      `lstk answered with output schema version ${String(envelope.schemaVersion)}, which this MCP server does not know. Upgrade the MCP server, or run the command yourself.`
    );
  }
  if (envelope.status !== "ok") {
    const error = isObject(envelope.error) ? envelope.error : {};
    const actions = Array.isArray(error.actions)
      ? error.actions.filter(isObject).map((a) => ({
          id: typeof a.id === "string" ? a.id : undefined,
          command: typeof a.command === "string" ? a.command : undefined,
        }))
      : [];
    return fail(
      typeof error.code === "string" ? error.code : "UNKNOWN_ERROR",
      typeof error.message === "string" ? error.message : "lstk reported an error.",
      actions
    );
  }
  try {
    return { ok: true, data: readData(envelope.data) };
  } catch (error) {
    if (!(error instanceof ShapeError)) throw error;
    return fail(
      "INVALID_OUTPUT",
      `lstk's answer does not have the shape this MCP server expects (${error.message}). Upgrade the MCP server, or run the command yourself.`
    );
  }
}

/** A field of lstk's answer that is missing or of the wrong type; names the field, never its value */
class ShapeError extends Error {}

const expectObject = (value: unknown, field: string): Record<string, unknown> => {
  if (!isObject(value)) throw new ShapeError(`\`${field}\` is not an object`);
  return value;
};
const expectString = (value: unknown, field: string): string => {
  if (typeof value !== "string") throw new ShapeError(`\`${field}\` is not a string`);
  return value;
};
const optionalString = (value: unknown, field: string): string | undefined =>
  value === undefined || value === null ? undefined : expectString(value, field);
const expectBoolean = (value: unknown, field: string): boolean => {
  if (typeof value !== "boolean") throw new ShapeError(`\`${field}\` is not a boolean`);
  return value;
};
const expectCount = (value: unknown, field: string): number => {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0) {
    throw new ShapeError(`\`${field}\` is not a count`);
  }
  return value;
};
const optionalCount = (value: unknown, field: string): number | undefined =>
  value === undefined || value === null ? undefined : expectCount(value, field);
const expectArray = <T>(
  value: unknown,
  field: string,
  read: (item: unknown, at: string) => T
): T[] => {
  if (!Array.isArray(value)) throw new ShapeError(`\`${field}\` is not a list`);
  return value.map((item, i) => read(item, `${field}[${i}]`));
};
const optionalArray = <T>(
  value: unknown,
  field: string,
  read: (item: unknown, at: string) => T
): T[] | undefined =>
  value === undefined || value === null ? undefined : expectArray(value, field, read);

/**
 * Copies the fields this server uses out of lstk's `data`, checking each one's type, so a changed
 * lstk can neither put a non-string into a command line nor a non-number into a table.
 */
function readData(value: unknown): DetectData {
  const data = expectObject(value, "data");
  const result: DetectData = {
    tools: expectArray(data.tools, "data.tools", expectString),
    matches: expectArray(data.matches, "data.matches", (item, at) => {
      const match = expectObject(item, at);
      return {
        tool: expectString(match.tool, `${at}.tool`),
        path: expectString(match.path, `${at}.path`),
        template: optionalString(match.template, `${at}.template`),
      };
    }),
  };
  if (data.support !== undefined && data.support !== null) {
    result.support = readSupport(data.support);
  }
  return result;
}

function readSupport(value: unknown): DetectSupport {
  const support = expectObject(value, "data.support");
  const at = (field: string) => `data.support.${field}`;
  const result: DetectSupport = {
    applicable: expectBoolean(support.applicable, at("applicable")),
    reason: optionalString(support.reason, at("reason")),
    tools: expectArray(support.tools, at("tools"), expectString),
    analyzed: expectCount(support.analyzed, at("analyzed")),
    supported: expectCount(support.supported, at("supported")),
    unsupported: expectCount(support.unsupported, at("unsupported")),
    noLicense: expectCount(support.noLicense, at("noLicense")),
    licenseChecked: expectBoolean(support.licenseChecked, at("licenseChecked")),
  };
  if (support.modules !== undefined && support.modules !== null) {
    const modules = expectObject(support.modules, at("modules"));
    result.modules = {
      analyzed: expectCount(modules.analyzed, at("modules.analyzed")),
      notAnalyzed:
        optionalArray(modules.notAnalyzed, at("modules.notAnalyzed"), (item, path) => {
          const module = expectObject(item, path);
          return {
            tool: expectString(module.tool, `${path}.tool`),
            address: expectString(module.address, `${path}.address`),
            source: optionalString(module.source, `${path}.source`),
          };
        }) ?? [],
    };
  }
  result.resources = optionalArray(support.resources, at("resources"), (item, path) => {
    const resource = expectObject(item, path);
    return {
      tool: expectString(resource.tool, `${path}.tool`),
      address: expectString(resource.address, `${path}.address`),
      type: expectString(resource.type, `${path}.type`),
      file: optionalString(resource.file, `${path}.file`),
      line: optionalCount(resource.line, `${path}.line`),
      status: expectString(resource.status, `${path}.status`),
    };
  });
  if (result.resources === undefined) delete result.resources;
  return result;
}

export type DeployTarget =
  | { kind: "single"; type: DetectTool; template?: string; path: string }
  | { kind: "multiple"; matches: DetectMatch[] }
  | { kind: "none"; reason?: string };

const DEPLOY_TOOLS: readonly string[] = ["terraform", "cdk", "sam"];

/**
 * What `projectType: auto` deploys. lstk's `sam` covers plain CloudFormation templates too, which the
 * deployer's SAM path deploys with the template lstk named.
 */
export function resolveDeployTarget(data: DetectData): DeployTarget {
  const matches = data.matches.filter((m) => DEPLOY_TOOLS.includes(m.tool));
  if (matches.length === 0) return { kind: "none", reason: data.support?.reason };
  if (matches.length > 1) return { kind: "multiple", matches };
  const [match] = matches;
  return {
    kind: "single",
    type: match.tool as DetectTool,
    path: match.path,
    template: match.template,
  };
}

/**
 * The template lstk found, if `sam build` must be told it: SAM finds `template.yaml`/`.yml` itself.
 * Only `sam build` gets it; `sam deploy` then uses the template the build wrote, whose functions
 * carry their installed dependencies.
 */
export function samBuildTemplate(template: string | undefined): string | undefined {
  return template && !/^template\.ya?ml$/.test(template) ? template : undefined;
}

const TOOL_NAMES: Record<string, string> = {
  terraform: "Terraform",
  cdk: "CDK",
  sam: "SAM/CloudFormation",
};

const toolName = (tool: string): string =>
  Object.prototype.hasOwnProperty.call(TOOL_NAMES, tool) ? TOOL_NAMES[tool] : escapeText(tool);

const cell = (value: unknown): string =>
  value === undefined || value === null || value === "" ? "-" : escapeText(value);

const plural = (count: number, word: string): string => `${count} ${word}${count === 1 ? "" : "s"}`;

/** The flagged resources as table lines, every lstk string escaped for its cell */
function resourceTable(resources: DetectResource[]): string[] {
  return [
    "| Resource | Type | Finding | Location |",
    "|---|---|---|---|",
    ...resources.map(
      (r) =>
        `| ${cell(r.address)} | ${cell(r.type)} | ${cell(r.status)} | ${cell(
          r.file ? (r.line ? `${r.file}:${r.line}` : r.file) : ""
        )} |`
    ),
  ];
}

/** One line about a match, for lists in responses */
export function describeMatch(match: DetectMatch): string {
  const where = match.path && match.path !== "." ? ` in ${codeSpan(match.path)}` : "";
  const template = match.template ? `, template ${codeSpan(match.template)}` : "";
  return `${toolName(match.tool)}${where}${template}`;
}

/** The markdown answer of the `detect` action */
export function renderDetectReport(
  data: DetectData,
  { command, unsupported }: { command: string; unsupported: boolean }
): string {
  const lines: string[] = ["# IaC detection", "", `**Ran:** ${codeSpan(command)}`, ""];

  if (data.matches.length === 0) {
    lines.push("No infrastructure-as-code project was found in this directory.");
    if (data.support?.reason) lines.push("", `lstk: ${escapeText(data.support.reason)}`);
    return lines.join("\n");
  }

  lines.push("## Detected", "", ...data.matches.map((m) => `- ${describeMatch(m)}`), "");

  const support = data.support;
  if (!support || !support.applicable) {
    lines.push("lstk did not check which resources LocalStack supports.");
    if (support?.reason) lines.push("", `lstk: ${escapeText(support.reason)}`);
    return lines.join("\n");
  }

  lines.push(
    "## LocalStack support",
    "",
    "| Checked | Supported | Not supported by LocalStack | Not in your license |",
    "|---|---|---|---|",
    `| ${support.analyzed} | ${support.supported} | ${support.unsupported} | ${support.noLicense} |`,
    ""
  );

  if (!support.licenseChecked) {
    lines.push(
      "⚠️ lstk could not reach the emulator, so it did not check which resources your license includes.",
      ""
    );
  }

  const notAnalyzed = support.modules?.notAnalyzed ?? [];
  if (notAnalyzed.length > 0) {
    lines.push("**Not analyzed:**", "");
    for (const module of notAnalyzed) {
      const source = module.source ? ` (source ${codeSpan(module.source)})` : "";
      const hint =
        module.tool === "cdk"
          ? ": the CDK app has not been synthesized. Run `lstk cdk synth` in the project, then detect again."
          : "";
      lines.push(`- ${toolName(module.tool)} ${codeSpan(module.address)}${source}${hint}`);
    }
    lines.push("");
  }

  const flagged = support.unsupported + support.noLicense;
  if (unsupported) {
    const resources = support.resources ?? [];
    if (resources.length === 0) {
      lines.push("No unsupported resources found.");
    } else {
      lines.push("## Flagged resources", "", ...resourceTable(resources));
    }
  } else if (flagged > 0) {
    lines.push("To list them, run the `detect` action again with `unsupported: true`.");
  }

  while (lines[lines.length - 1] === "") lines.pop();
  lines.push(
    "",
    "_lstk analyzes resource types only: data sources, parameters, conditions and resource properties are not checked._"
  );
  return lines.join("\n").trimEnd();
}

/**
 * What `deploy` tells about LocalStack support, before its report and in its errors: the counts and,
 * when lstk listed them (`--unsupported`), each flagged resource. Empty when nothing is flagged.
 */
export function renderSupportSummary(data: DetectData): string {
  const support = data.support;
  if (!support || !support.applicable) return "";
  const parts: string[] = [];
  if (support.unsupported > 0)
    parts.push(`${plural(support.unsupported, "resource")} not supported by LocalStack`);
  if (support.noLicense > 0)
    parts.push(`${plural(support.noLicense, "resource")} not included in your license`);
  if (parts.length === 0) return "";

  const lines = [
    `**⚠️ LocalStack support:** \`lstk deploy detect\` found ${parts.join(" and ")}, out of ${support.analyzed} checked. The deployment may fail on them, or create them without the behavior AWS has.`,
  ];
  const resources = support.resources ?? [];
  if (resources.length > 0) {
    lines.push("", ...resourceTable(resources));
  } else {
    lines.push("", "Run the deployer's `detect` action with `unsupported: true` to list them.");
  }
  return lines.join("\n");
}

/** Removes a secret from text lstk printed, before it reaches a response */
export function redactSecret(text: string, secret: string | undefined): string {
  const value = secret?.trim();
  if (!value || value.length < 4) return text;
  return text.split(value).join("[REDACTED]");
}
