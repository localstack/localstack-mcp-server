import { runCommand } from "../../core/command-runner";
import { localstackEndpointUrl } from "../../core/localstack-env";
import { LSTK_INSTALL_MESSAGE } from "./deployment-utils";
import {
  buildDetectArgs,
  parseDetectOutput,
  redactSecret,
  type DetectOutcome,
} from "./lstk-detect.logic";

const DETECT_TIMEOUT_MS = 120_000;

/**
 * Variables lstk needs: to start (it is an npm shim run by Node, on each platform), to find its
 * config, and to reach the emulator and the license API through a proxy or a TLS-intercepting
 * network. Names match case-insensitively, and every spelling present is passed (`https_proxy`
 * as well as `HTTPS_PROXY`).
 */
const PASS_THROUGH = [
  "PATH",
  "HOME",
  "USERPROFILE",
  "SystemRoot",
  "APPDATA",
  "LOCALAPPDATA",
  "TMPDIR",
  "TEMP",
  "TMP",
  "XDG_CONFIG_HOME",
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "NO_PROXY",
  "ALL_PROXY",
  "SSL_CERT_FILE",
  "SSL_CERT_DIR",
  "NODE_EXTRA_CA_CERTS",
];

/**
 * The environment of `lstk deploy detect`: only what lstk needs to start, the auth token it requires,
 * and the emulator to ask about the license as `LSTK_ENDPOINT_URL`, which lstk prefers over
 * `AWS_ENDPOINT_URL`. No `AWS_*` variable is passed, so the user's shell cannot redirect it.
 */
export function buildDetectEnv(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const child: NodeJS.ProcessEnv = {};
  const wanted = new Set(PASS_THROUGH.map((name) => name.toUpperCase()));
  for (const [key, value] of Object.entries(env)) {
    if (value !== undefined && wanted.has(key.toUpperCase())) child[key] = value;
  }
  if (env.LOCALSTACK_AUTH_TOKEN) child.LOCALSTACK_AUTH_TOKEN = env.LOCALSTACK_AUTH_TOKEN;
  child.LSTK_ENDPOINT_URL = localstackEndpointUrl(env);
  return child;
}

/** Runs `lstk deploy detect` in `directory` and reads its answer */
export async function runLstkDetect(
  directory: string,
  unsupported: boolean
): Promise<DetectOutcome> {
  const token = process.env.LOCALSTACK_AUTH_TOKEN;
  const result = await runCommand("lstk", buildDetectArgs(directory, unsupported), {
    cwd: directory,
    timeout: DETECT_TIMEOUT_MS,
    env: buildDetectEnv(),
  });

  if (result.error && /ENOENT/.test(result.error.message) && !result.stdout.trim()) {
    return { ok: false, code: "LSTK_NOT_INSTALLED", message: LSTK_INSTALL_MESSAGE, actions: [] };
  }

  const outcome = parseDetectOutput(result.stdout);
  if (outcome.ok) return outcome;

  // Output that is not lstk's envelope: show what lstk printed instead of a parse error.
  const printed = (result.stderr || result.error?.message || "").trim();
  const message =
    outcome.code === "INVALID_OUTPUT" && printed
      ? `${outcome.message}\n\n${printed}`
      : outcome.message;
  return { ...outcome, message: redactSecret(message, token) };
}
