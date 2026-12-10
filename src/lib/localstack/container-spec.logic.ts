/**
 * Pure builder for the LocalStack container spec (dockerode `createContainer` options).
 *
 * The MCP server starts LocalStack itself, so it works without lstk installed. The
 * container follows lstk's (internal/config/containers.go in github.com/localstack/lstk)
 * except for the differences listed in AGENTS.md ("Known deviations"). Anchors:
 *   - image `localstack/localstack-pro:latest` (pro unconditional), `--stack snowflake`
 *     ⇒ `localstack/snowflake:latest` (LOCALSTACK_SNOWFLAKE_IMAGE_NAME overrides it)
 *   - container name `localstack-main`, also injected as `MAIN_CONTAINER_NAME` env
 *   - ports 4566, 443 (only when GATEWAY_LISTEN is unset) and the external service
 *     range 4510–4560 inclusive; bind host 127.0.0.1 on a host, 0.0.0.0 in Docker
 *   - volume dir → /var/lib/localstack, docker socket → /var/run/docker.sock
 *   - GATEWAY_LISTEN forwarded host-stripped (`:4566,:443`) — the host part belongs
 *     only in the port bindings, never inside the container
 */

export const DEFAULT_AWS_IMAGE = "localstack/localstack-pro:latest";
export const DEFAULT_SNOWFLAKE_IMAGE = "localstack/snowflake:latest";
export const DEFAULT_AZURE_IMAGE = "localstack/localstack-azure:latest";
export const DEFAULT_GATEWAY_CONTAINER_PORT = 4566;
export const DEFAULT_HTTPS_GATEWAY_PORT = 443;
export const DEFAULT_SERVICE_PORT_START = 4510;
export const DEFAULT_SERVICE_PORT_END = 4560; // inclusive — 51 ports, CLI parity
export const NAMED_VOLUME_NAME = "localstack-mcp";
const VOLUME_CONTAINER_PATH = "/var/lib/localstack";
const DOCKER_SOCKET_CONTAINER_PATH = "/var/run/docker.sock";

/**
 * Env vars that configure how MCP clients/tools reach LocalStack. They must never
 * leak into the runtime container, where they would corrupt its own URL generation.
 */
const CLIENT_ONLY_ENV_KEYS = new Set([
  "HOSTNAME",
  "LOCALSTACK_HOSTNAME",
  "LOCALSTACK_PORT",
  "AWS_ENDPOINT_URL",
  "AWS_ENDPOINT_URL_S3",
  "S3_ENDPOINT",
  "AWS_S3_FORCE_PATH_STYLE",
  "LOCALSTACK_AUTH_TOKEN", // re-added deliberately as a reserved key
  "LOCALSTACK_API_KEY",
  "LOCALSTACK_IMAGE_NAME", // selects the image; not runtime config
  "LOCALSTACK_VOLUME_DIR", // host-side path; meaningless inside the container
  // Selects the Snowflake image, as LOCALSTACK_IMAGE_NAME does the AWS one.
  "LOCALSTACK_SNOWFLAKE_IMAGE_NAME",
  // The Azure client tool's settings: the entrypoint would re-export them unprefixed.
  "LOCALSTACK_AZURE_IMAGE_NAME",
  "LOCALSTACK_AZ_PATH",
  "LOCALSTACK_AZ_CONFIG_DIR",
  "LOCALSTACK_AZ_WORKDIR",
  "LOCALSTACK_AZ_TIMEOUT_SECONDS",
]);

/**
 * Unprefixed LocalStack config vars commonly set on hosts that the builder forwards.
 * The CLI forwarded ~250 documented names; anything not listed here still reaches the
 * container via `LOCALSTACK_<NAME>` prefixing, which the runtime aliases natively.
 */
const FORWARDED_CONFIG_ENV_NAMES = new Set([
  "DEBUG",
  "LS_LOG",
  "SERVICES",
  "PERSISTENCE",
  "EAGER_SERVICE_LOADING",
  "ENFORCE_IAM",
  "IAM_SOFT_MODE",
  "EXTENSION_AUTO_INSTALL",
  "APP_INSPECTOR",
  "DNS_ADDRESS",
  "MAIN_DOCKER_NETWORK",
]);
const FORWARDED_CONFIG_ENV_PREFIXES = ["LAMBDA_", "CFN_", "SNOWFLAKE_", "SF_"];
/** The Azure emulator's own settings (LS_AZURE_ENFORCE_RBAC, ...), for the Azure stack only. */
const AZURE_CONFIG_ENV_PREFIX = "LS_AZURE_";

/** Same detector list the localstack CLI uses to tag agent-driven starts. */
const AI_AGENT_DETECTORS: Array<[string, string[]]> = [
  ["cursor", ["CURSOR_TRACE_ID"]],
  ["cursor-cli", ["CURSOR_AGENT"]],
  ["gemini", ["GEMINI_CLI"]],
  ["codex", ["CODEX_SANDBOX", "CODEX_CI", "CODEX_THREAD_ID"]],
  ["cowork", ["CLAUDE_CODE_IS_COWORK"]],
  ["claude-code", ["CLAUDECODE", "CLAUDE_CODE"]],
  ["github-copilot", ["COPILOT_MODEL", "COPILOT_ALLOW_ALL", "COPILOT_GITHUB_TOKEN"]],
  ["goose", ["GOOSE_PROVIDER"]],
  ["augment", ["AUGMENT_AGENT"]],
  ["opencode", ["OPENCODE", "OPENCODE_CALLER", "OPENCODE_CLIENT"]],
  ["antigravity", ["ANTIGRAVITY_AGENT"]],
  ["devin", ["__COG_BASHRC_SOURCED", "__COG_SHELL_INTEGRATION_SCRIPT", "__COG_SKIP_PYENV"]],
  ["replit", ["REPL_ID"]],
];

export type LocalStackStack = "aws" | "snowflake" | "azure";

/** The name the start action gives a new container when MAIN_CONTAINER_NAME is unset. */
export const DEFAULT_CONTAINER_NAME = "localstack-main";

/** Stacks in the order their lstk names are preferred during detection. */
const LSTK_STACKS: readonly LocalStackStack[] = ["aws", "snowflake", "azure"];

/**
 * lstk's derived container name: `localstack-{type}` for the `latest` tag, else
 * `localstack-{type}-{tag}` (`ContainerConfig.defaultName` in lstk's
 * `internal/config/containers.go`). The server does not create containers under these
 * names, but finds and manages ones lstk started.
 */
const LSTK_CONTAINER_NAME = /^localstack-(aws|snowflake|azure)(?:-([A-Za-z0-9_.-]+))?$/;

/**
 * The label lstk puts on every container it creates (`managedLabelKey` in lstk's
 * `internal/runtime/docker.go`). A name alone cannot tell a tagged lstk container
 * (`localstack-aws-dev`) from the Lambda containers LocalStack starts under its own
 * name plus a suffix (`localstack-aws-dev-lambda-...`), so names other than the exact
 * ones below count only with this label.
 */
export const LSTK_MANAGED_LABEL = "cloud.localstack.lstk";

export type ContainerLabels = Record<string, string> | undefined;

/** How the known names are described to users, for example in "not found" errors. */
export const KNOWN_CONTAINER_NAMES_DESCRIPTION =
  `"${DEFAULT_CONTAINER_NAME}", "localstack-aws", "localstack-snowflake" or ` +
  `"localstack-azure", or a container lstk started under another name`;

function isLstkManaged(labels: ContainerLabels): boolean {
  return labels?.[LSTK_MANAGED_LABEL] === "true";
}

/**
 * The stack an lstk container belongs to, judged by its name: `localstack-{type}`, or
 * `localstack-{type}-{tag}` when lstk's label is present. Undefined otherwise.
 */
export function lstkContainerStack(
  name: string,
  labels?: ContainerLabels
): LocalStackStack | undefined {
  const match = LSTK_CONTAINER_NAME.exec(name);
  if (!match || (match[2] && !isLstkManaged(labels))) return undefined;
  return match[1] as LocalStackStack;
}

/**
 * Detection order of a container when MAIN_CONTAINER_NAME is unset: lower wins.
 * `localstack-main` first, then lstk's names by stack (the `latest` name before a
 * tagged one), then any other container lstk started (a custom `container_name`).
 * Undefined for a container the server does not recognize.
 */
export function knownContainerNameRank(name: string, labels?: ContainerLabels): number | undefined {
  if (name === DEFAULT_CONTAINER_NAME) return 0;
  const stack = lstkContainerStack(name, labels);
  if (stack) {
    const tagged = name !== `localstack-${stack}`;
    return 1 + LSTK_STACKS.indexOf(stack) * 2 + (tagged ? 1 : 0);
  }
  if (isLstkManaged(labels)) return 1 + LSTK_STACKS.length * 2;
  return undefined;
}

export type VolumeResolution = { type: "bind"; source: string } | { type: "volume"; name: string };

export interface GatewayListenEntry {
  host: string;
  port: number;
}

export interface ContainerSpecInput {
  stack: LocalStackStack;
  /** Tool-level env overrides (`envVars` argument of localstack-management start). */
  envVars?: Record<string, string>;
  hostEnv: Record<string, string | undefined>;
  authToken: string;
  /** Whether the MCP server itself runs inside a container (changes bind IP + volume). */
  isInDocker: boolean;
  volume: VolumeResolution;
  serverVersion: string;
  /** Overrides for restart-in-place recreation: reuse the original container's identity. */
  imageOverride?: string;
  containerNameOverride?: string;
  /** Labels of the original container to keep, such as lstk's. */
  labelsOverride?: Record<string, string>;
}

export interface PortBindingEntry {
  containerPort: number;
  hostIp: string;
  hostPort: number;
}

export interface LocalStackContainerSpec {
  name: string;
  Image: string;
  Env: string[];
  ExposedPorts: Record<string, Record<string, never>>;
  Labels?: Record<string, string>;
  HostConfig: {
    AutoRemove: boolean;
    PortBindings: Record<string, Array<{ HostIp: string; HostPort: string }>>;
    Mounts: Array<{ Type: "bind" | "volume"; Source: string; Target: string }>;
    NetworkMode?: string;
  };
}

export function resolveImage(
  stack: LocalStackStack,
  hostEnv: Record<string, string | undefined>
): string {
  // Each non-AWS stack has its own override: an AWS IMAGE_NAME must not replace its image.
  if (stack === "snowflake") {
    return hostEnv.LOCALSTACK_SNOWFLAKE_IMAGE_NAME?.trim() || DEFAULT_SNOWFLAKE_IMAGE;
  }
  if (stack === "azure") return hostEnv.LOCALSTACK_AZURE_IMAGE_NAME?.trim() || DEFAULT_AZURE_IMAGE;
  const override = hostEnv.LOCALSTACK_IMAGE_NAME?.trim() || hostEnv.IMAGE_NAME?.trim();
  return override || DEFAULT_AWS_IMAGE;
}

/** Which stack a LocalStack container image belongs to (undefined when unknown). */
export function stackFromImage(image?: string): LocalStackStack | undefined {
  if (!image) return undefined;
  // snowflake-next is the preview image, which lstk also counts as Snowflake.
  if (/\/snowflake(-next)?(:|@|$)/.test(image)) return "snowflake";
  if (/(^|\/)localstack-azure(-alpha)?(:|@|$)/.test(image)) return "azure";
  return "aws";
}

/** The container name the user configured (MAIN_CONTAINER_NAME), or undefined. */
export function configuredContainerName(
  hostEnv: Record<string, string | undefined>
): string | undefined {
  return (
    hostEnv.MAIN_CONTAINER_NAME?.trim() ||
    hostEnv.LOCALSTACK_MAIN_CONTAINER_NAME?.trim() ||
    undefined
  );
}

/** The name for a new container: the configured one, else `localstack-main`. */
export function resolveContainerName(hostEnv: Record<string, string | undefined>): string {
  return configuredContainerName(hostEnv) || DEFAULT_CONTAINER_NAME;
}

/**
 * Whether a stopped container belongs to the stack, so `stop` may remove it: the
 * configured name, else `localstack-main` and the stack's lstk containers. lstk's names
 * need lstk's label here even without a tag: removing is riskier than detecting, and a
 * `localstack-aws` without the label was not created by lstk (for example a compose
 * service), so it is not ours to clean up.
 */
export function isStackContainerName(
  hostEnv: Record<string, string | undefined>,
  stack: LocalStackStack,
  name: string,
  labels?: ContainerLabels
): boolean {
  const configured = configuredContainerName(hostEnv);
  if (configured) return name === configured;
  if (name === DEFAULT_CONTAINER_NAME) return true;
  return isLstkManaged(labels) && lstkContainerStack(name, labels) === stack;
}

function parsePort(text: string, context: string): number {
  const port = Number(text);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`Invalid ${context} "${text}": port must be an integer 1-65535.`);
  }
  return port;
}

/**
 * Parse a GATEWAY_LISTEN value (comma-separated `[host]:port` / `host:port` / `:port`
 * / bare `port` entries). Hosts are stored bracket-less; IPv6 is handled explicitly
 * because a naive `lastIndexOf(":")` would split inside the address. Entries without a
 * host get the platform default bind IP; a host-only IPv6 (`[::1]`) gets the default
 * gateway port.
 */
export function parseGatewayListen(value: string, defaultIp: string): GatewayListenEntry[] {
  const entries = value
    .split(",")
    .map((entry) => entry.trim())
    .filter(Boolean);
  if (entries.length === 0) {
    throw new Error(`Invalid GATEWAY_LISTEN "${value}": no host:port entries.`);
  }
  return entries.map((entry) => {
    let host = "";
    let portText: string | undefined;
    const bracket = entry.match(/^\[([^\]]+)\](?::(.+))?$/);
    if (bracket) {
      host = bracket[1]; // IPv6 address, stored without brackets
      portText = bracket[2];
    } else if (entry.includes(":")) {
      const idx = entry.lastIndexOf(":");
      host = entry.slice(0, idx);
      portText = entry.slice(idx + 1);
    } else {
      portText = entry; // bare port (intentionally NOT treated as a hostname, unlike the CLI)
    }
    const port =
      portText === undefined
        ? DEFAULT_GATEWAY_CONTAINER_PORT
        : parsePort(portText, `GATEWAY_LISTEN entry "${entry}"`);
    return { host: host || defaultIp, port };
  });
}

/** Re-bracket an IPv6 host for the container-side GATEWAY_LISTEN value / a Docker HostIp is fine bare. */
function gatewayListenHostPart(host: string, defaultIp: string): string {
  if (host === defaultIp) return "";
  return host.includes(":") ? `[${host}]` : host;
}

export function detectAiAgent(hostEnv: Record<string, string | undefined>): string | undefined {
  for (const [agent, markers] of AI_AGENT_DETECTORS) {
    if (markers.some((marker) => hostEnv[marker])) return agent;
  }
  return undefined;
}

export interface VolumeResolutionInput {
  hostEnv: Record<string, string | undefined>;
  isInDocker: boolean;
  platform: NodeJS.Platform;
  homedir: string;
}

/**
 * Where LocalStack state lives. Host runs default to the exact per-OS directory the
 * localstack CLI used, so existing users' state carries over. Inside Docker the
 * source path must be meaningful to the HOST daemon: an explicit LOCALSTACK_VOLUME_DIR
 * wins; a legacy XDG_CACHE_HOME (identical-path mount from the pre-migration setup)
 * keeps old DooD state; otherwise a named volume avoids host paths entirely.
 */
export function resolveVolume({
  hostEnv,
  isInDocker,
  platform,
  homedir,
}: VolumeResolutionInput): VolumeResolution {
  const explicit = hostEnv.LOCALSTACK_VOLUME_DIR?.trim();
  if (explicit) return { type: "bind", source: normalizeBindPath(explicit) };

  if (isInDocker) {
    // Only an ABSOLUTE legacy cache path can be a valid host bind source; a relative
    // XDG_CACHE_HOME (or none) falls through to the named volume.
    const legacyCache = hostEnv.XDG_CACHE_HOME?.trim();
    if (legacyCache && legacyCache.startsWith("/")) {
      return { type: "bind", source: joinPosix(legacyCache, "localstack", "volume") };
    }
    return { type: "volume", name: NAMED_VOLUME_NAME };
  }

  if (platform === "darwin") {
    return {
      type: "bind",
      source: joinPosix(homedir, "Library", "Caches", "localstack", "volume"),
    };
  }
  if (platform === "win32") {
    const localAppData = hostEnv.LOCALAPPDATA?.trim() || `${homedir}\\AppData\\Local`;
    return {
      type: "bind",
      source: normalizeBindPath(`${localAppData}\\cache\\localstack\\volume`),
    };
  }
  const cacheHome = hostEnv.XDG_CACHE_HOME?.trim();
  const cacheBase =
    cacheHome && cacheHome.startsWith("/") ? cacheHome : joinPosix(homedir, ".cache");
  return { type: "bind", source: joinPosix(cacheBase, "localstack", "volume") };
}

function joinPosix(...parts: string[]): string {
  return parts.join("/").replace(/\/+/g, "/");
}

/** Docker Desktop accepts drive-letter paths with forward slashes; avoids `\` escaping woes. */
function normalizeBindPath(p: string): string {
  const forward = p.replace(/\\/g, "/");
  // Collapse duplicate separators (e.g. a trailing backslash in LOCALAPPDATA) while
  // preserving a leading UNC "//".
  const leading = forward.startsWith("//") ? "//" : "";
  return leading + forward.slice(leading.length).replace(/\/{2,}/g, "/");
}

interface ResolvedPorts {
  bindings: PortBindingEntry[];
  containerGatewayListen: string;
  servicePortStart: number;
  servicePortEnd: number;
}

function firstDefined(
  keys: string[],
  ...sources: Array<Record<string, string | undefined>>
): string | undefined {
  for (const source of sources) {
    for (const key of keys) {
      const value = source[key];
      if (value !== undefined && value !== "") return value;
    }
  }
  return undefined;
}

/** Upper bound on how many external-service ports we will enumerate (default is 51). */
const MAX_SERVICE_PORT_SPAN = 1000;

function resolvePorts(input: ContainerSpecInput): ResolvedPorts {
  const { hostEnv, envVars = {} } = input;
  const defaultIp = input.isInDocker ? "0.0.0.0" : "127.0.0.1";

  const startRaw = firstDefined(
    ["EXTERNAL_SERVICE_PORTS_START", "LOCALSTACK_EXTERNAL_SERVICE_PORTS_START"],
    envVars,
    hostEnv
  );
  const servicePortStart = startRaw ? Number(startRaw) : DEFAULT_SERVICE_PORT_START;
  const endRaw = firstDefined(
    ["EXTERNAL_SERVICE_PORTS_END", "LOCALSTACK_EXTERNAL_SERVICE_PORTS_END"],
    envVars,
    hostEnv
  );
  const servicePortEnd = endRaw ? Number(endRaw) : servicePortStart + 50;
  if (
    !Number.isInteger(servicePortStart) ||
    !Number.isInteger(servicePortEnd) ||
    servicePortStart < 1 ||
    servicePortEnd > 65535 ||
    servicePortEnd < servicePortStart
  ) {
    throw new Error(
      `Invalid EXTERNAL_SERVICE_PORTS range ${servicePortStart}-${servicePortEnd}: expected 1 <= start <= end <= 65535.`
    );
  }
  if (servicePortEnd - servicePortStart + 1 > MAX_SERVICE_PORT_SPAN) {
    throw new Error(
      `EXTERNAL_SERVICE_PORTS range ${servicePortStart}-${servicePortEnd} spans more than ${MAX_SERVICE_PORT_SPAN} ports; narrow it.`
    );
  }

  const bindings: PortBindingEntry[] = [];
  const seen = new Set<string>();
  const claimedContainerPorts = new Set<number>();
  const bindingKey = (b: PortBindingEntry) => `${b.containerPort}/${b.hostIp}/${b.hostPort}`;
  const addBinding = (b: PortBindingEntry) => {
    const key = bindingKey(b);
    if (seen.has(key)) return; // dedupe identical triples (a repeated GATEWAY_LISTEN entry)
    seen.add(key);
    claimedContainerPorts.add(b.containerPort);
    bindings.push(b);
  };

  let containerGatewayListen: string;
  // The bind host for the whole published set: the CLI binds all ports to
  // GATEWAY_LISTEN[0].host, so a `0.0.0.0:4566` listener also exposes the service range.
  let serviceBindHost = defaultIp;

  const gatewayListenRaw = firstDefined(
    ["GATEWAY_LISTEN", "LOCALSTACK_GATEWAY_LISTEN"],
    envVars,
    hostEnv
  );
  if (gatewayListenRaw) {
    const entries = parseGatewayListen(gatewayListenRaw, defaultIp);
    serviceBindHost = entries[0].host;
    for (const entry of entries) {
      addBinding({ containerPort: entry.port, hostIp: entry.host, hostPort: entry.port });
    }
    // Container-side value: strip the host when it equals the default bind IP (`:4566`),
    // keep explicit hosts, re-bracketing IPv6 so the runtime's parser accepts it.
    containerGatewayListen = entries
      .map((entry) => `${gatewayListenHostPart(entry.host, defaultIp)}:${entry.port}`)
      .join(",");
  } else {
    // Default: gateway on <LOCALSTACK_PORT||4566> host-side (container always 4566),
    // plus the HTTPS gateway on 443 — the pro CLI adds it only when GATEWAY_LISTEN
    // is unset, and so do we.
    const hostGatewayPort = hostEnv.LOCALSTACK_PORT
      ? parsePort(hostEnv.LOCALSTACK_PORT, "LOCALSTACK_PORT")
      : DEFAULT_GATEWAY_CONTAINER_PORT;
    addBinding({
      containerPort: DEFAULT_GATEWAY_CONTAINER_PORT,
      hostIp: defaultIp,
      hostPort: hostGatewayPort,
    });
    addBinding({
      containerPort: DEFAULT_HTTPS_GATEWAY_PORT,
      hostIp: defaultIp,
      hostPort: DEFAULT_HTTPS_GATEWAY_PORT,
    });
    containerGatewayListen = `:${DEFAULT_GATEWAY_CONTAINER_PORT},:${DEFAULT_HTTPS_GATEWAY_PORT}`;
  }

  // The Engine API has no range syntax — enumerate every service port, skipping any
  // that a gateway entry already claims (a duplicate mapping fails the container start).
  for (let port = servicePortStart; port <= servicePortEnd; port++) {
    if (claimedContainerPorts.has(port)) continue;
    addBinding({ containerPort: port, hostIp: serviceBindHost, hostPort: port });
  }

  return { bindings, containerGatewayListen, servicePortStart, servicePortEnd };
}

function buildEnv(input: ContainerSpecInput, ports: ResolvedPorts, name: string): string[] {
  const { hostEnv, envVars = {} } = input;
  const env = new Map<string, string>();

  // (a) curated unprefixed config vars set on the host
  for (const [key, value] of Object.entries(hostEnv)) {
    if (value === undefined) continue;
    const forwarded =
      FORWARDED_CONFIG_ENV_NAMES.has(key) ||
      FORWARDED_CONFIG_ENV_PREFIXES.some((prefix) => key.startsWith(prefix)) ||
      (input.stack === "azure" && key.startsWith(AZURE_CONFIG_ENV_PREFIX));
    if (forwarded) env.set(key, value);
  }

  // (b) all LOCALSTACK_* / PROVIDER_OVERRIDE_* host vars minus client-only keys
  for (const [key, value] of Object.entries(hostEnv)) {
    if (value === undefined || CLIENT_ONLY_ENV_KEYS.has(key)) continue;
    if (key.startsWith("LOCALSTACK_") || key.startsWith("PROVIDER_OVERRIDE_")) {
      env.set(key, value);
    }
  }

  // (c) explicit tool envVars win over anything host-derived
  for (const [key, value] of Object.entries(envVars)) {
    if (CLIENT_ONLY_ENV_KEYS.has(key)) continue;
    env.set(key, value);
  }

  // (d) reserved keys the launcher owns — always last, always consistent with the
  // published ports and mounts.
  env.set("MAIN_CONTAINER_NAME", name);
  env.set("GATEWAY_LISTEN", ports.containerGatewayListen);
  env.set("EXTERNAL_SERVICE_PORTS_START", String(ports.servicePortStart));
  env.set("EXTERNAL_SERVICE_PORTS_END", String(ports.servicePortEnd));
  env.set("DOCKER_HOST", `unix://${DOCKER_SOCKET_CONTAINER_PATH}`);
  env.set("LOCALSTACK_AUTH_TOKEN", input.authToken);
  env.set("LOCALSTACK_CLIENT_NAME", "localstack-mcp-server");
  env.set("LOCALSTACK_CLIENT_VERSION", input.serverVersion);
  const aiAgent = detectAiAgent(hostEnv);
  if (aiAgent) env.set("AI_AGENT", aiAgent);

  // The container entrypoint re-exports `LOCALSTACK_X` -> `X` (except HOST/HOSTNAME/
  // <digit>), so a forwarded `LOCALSTACK_<K>` would silently override an unprefixed
  // value we control at runtime. For every key we set authoritatively here — the
  // reserved keys and any unprefixed tool `envVars` — drop its `LOCALSTACK_` alias so
  // our value actually wins inside the container.
  const authoritativeKeys = [
    "MAIN_CONTAINER_NAME",
    "GATEWAY_LISTEN",
    "EXTERNAL_SERVICE_PORTS_START",
    "EXTERNAL_SERVICE_PORTS_END",
    "DOCKER_HOST",
    ...Object.keys(envVars).filter((key) => !key.startsWith("LOCALSTACK_")),
  ];
  for (const key of authoritativeKeys) {
    env.delete(`LOCALSTACK_${key}`);
  }

  return Array.from(env.entries()).map(([key, value]) => `${key}=${value}`);
}

export function buildLocalStackContainerSpec(input: ContainerSpecInput): LocalStackContainerSpec {
  const name = input.containerNameOverride?.trim() || resolveContainerName(input.hostEnv);
  const image = input.imageOverride?.trim() || resolveImage(input.stack, input.hostEnv);
  const ports = resolvePorts(input);

  const exposedPorts: Record<string, Record<string, never>> = {};
  const portBindings: Record<string, Array<{ HostIp: string; HostPort: string }>> = {};
  for (const binding of ports.bindings) {
    const key = `${binding.containerPort}/tcp`;
    exposedPorts[key] = {};
    portBindings[key] = portBindings[key] || [];
    portBindings[key].push({ HostIp: binding.hostIp, HostPort: String(binding.hostPort) });
  }

  const mounts: LocalStackContainerSpec["HostConfig"]["Mounts"] = [
    input.volume.type === "bind"
      ? { Type: "bind", Source: input.volume.source, Target: VOLUME_CONTAINER_PATH }
      : { Type: "volume", Source: input.volume.name, Target: VOLUME_CONTAINER_PATH },
    {
      Type: "bind",
      Source: normalizeBindPath(input.hostEnv.DOCKER_SOCK?.trim() || DOCKER_SOCKET_CONTAINER_PATH),
      Target: DOCKER_SOCKET_CONTAINER_PATH,
    },
  ];

  const networkMode =
    input.envVars?.MAIN_DOCKER_NETWORK?.trim() ||
    input.hostEnv.MAIN_DOCKER_NETWORK?.trim() ||
    input.hostEnv.LOCALSTACK_MAIN_DOCKER_NETWORK?.trim();

  return {
    name,
    Image: image,
    Env: buildEnv(input, ports, name),
    ExposedPorts: exposedPorts,
    ...(input.labelsOverride && Object.keys(input.labelsOverride).length > 0
      ? { Labels: input.labelsOverride }
      : {}),
    HostConfig: {
      AutoRemove: true,
      PortBindings: portBindings,
      Mounts: mounts,
      ...(networkMode ? { NetworkMode: networkMode } : {}),
    },
  };
}
