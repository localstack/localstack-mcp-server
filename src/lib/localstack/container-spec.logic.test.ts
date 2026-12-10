import {
  buildLocalStackContainerSpec,
  detectAiAgent,
  parseGatewayListen,
  isStackContainerName,
  knownContainerNameRank,
  lstkContainerStack,
  resolveContainerName,
  resolveImage,
  resolveVolume,
  stackFromImage,
  type ContainerSpecInput,
} from "./container-spec.logic";

const baseInput = (overrides: Partial<ContainerSpecInput> = {}): ContainerSpecInput => ({
  stack: "aws",
  hostEnv: {},
  authToken: "ls-test-token",
  isInDocker: false,
  volume: { type: "bind", source: "/home/user/.cache/localstack/volume" },
  serverVersion: "0.5.0",
  ...overrides,
});

const envMap = (spec: ReturnType<typeof buildLocalStackContainerSpec>) =>
  Object.fromEntries(
    spec.Env.map((entry) => [
      entry.slice(0, entry.indexOf("=")),
      entry.slice(entry.indexOf("=") + 1),
    ])
  );

describe("resolveImage", () => {
  test("defaults to the pro image for the aws stack", () => {
    expect(resolveImage("aws", {})).toBe("localstack/localstack-pro:latest");
  });

  test("honors LOCALSTACK_IMAGE_NAME over IMAGE_NAME", () => {
    expect(
      resolveImage("aws", { LOCALSTACK_IMAGE_NAME: "my/img:1", IMAGE_NAME: "other/img:2" })
    ).toBe("my/img:1");
    expect(resolveImage("aws", { IMAGE_NAME: "other/img:2" })).toBe("other/img:2");
  });

  test("snowflake stack: the Snowflake image, overridable only by LOCALSTACK_SNOWFLAKE_IMAGE_NAME", () => {
    expect(
      resolveImage("snowflake", { IMAGE_NAME: "other/img:2", LOCALSTACK_IMAGE_NAME: "my/img:1" })
    ).toBe("localstack/snowflake:latest");
    expect(
      resolveImage("snowflake", {
        LOCALSTACK_SNOWFLAKE_IMAGE_NAME: " localstack/snowflake:2026.12.0 ",
      })
    ).toBe("localstack/snowflake:2026.12.0");
    expect(resolveImage("snowflake", { LOCALSTACK_SNOWFLAKE_IMAGE_NAME: "  " })).toBe(
      "localstack/snowflake:latest"
    );
    // The Snowflake override never changes the AWS image.
    expect(resolveImage("aws", { LOCALSTACK_SNOWFLAKE_IMAGE_NAME: "localstack/snowflake:1" })).toBe(
      "localstack/localstack-pro:latest"
    );
  });

  test("azure stack: the Azure image, overridable only by LOCALSTACK_AZURE_IMAGE_NAME", () => {
    expect(resolveImage("azure", { LOCALSTACK_IMAGE_NAME: "my/img:1" })).toBe(
      "localstack/localstack-azure:latest"
    );
    expect(resolveImage("azure", { LOCALSTACK_AZURE_IMAGE_NAME: "my/azure:2" })).toBe("my/azure:2");
  });
});

describe("stackFromImage", () => {
  test("names the Azure and Snowflake images; any other image is AWS", () => {
    expect(stackFromImage("localstack/localstack-azure:dev19-pinned")).toBe("azure");
    expect(stackFromImage("localstack/localstack-azure-alpha@sha256:ab")).toBe("azure");
    expect(stackFromImage("localstack/snowflake:latest")).toBe("snowflake");
    expect(stackFromImage("localstack/snowflake-next:latest")).toBe("snowflake");
    expect(stackFromImage("registry.corp/localstack/snowflake-next@sha256:ab")).toBe("snowflake");
    expect(stackFromImage("localstack/localstack-pro:latest")).toBe("aws");
  });
});

test("LOCALSTACK_SNOWFLAKE_IMAGE_NAME picks the image and never reaches the container", () => {
  const hostEnv = { LOCALSTACK_SNOWFLAKE_IMAGE_NAME: "localstack/snowflake-next:latest" };
  const spec = buildLocalStackContainerSpec(baseInput({ stack: "snowflake", hostEnv }));
  expect(spec.Image).toBe("localstack/snowflake-next:latest");
  const env = envMap(spec);
  expect(env.LOCALSTACK_SNOWFLAKE_IMAGE_NAME).toBeUndefined();
  expect(env.SNOWFLAKE_IMAGE_NAME).toBeUndefined();
});

test("the Azure emulator's LS_AZURE_ settings reach the Azure stack only; the Azure tool's never", () => {
  const hostEnv = { LS_AZURE_ENFORCE_RBAC: "1", LOCALSTACK_AZ_CONFIG_DIR: "/home/u/cfg" };
  const azure = envMap(buildLocalStackContainerSpec(baseInput({ stack: "azure", hostEnv })));
  expect(azure.LS_AZURE_ENFORCE_RBAC).toBe("1");
  expect(azure.LOCALSTACK_AZ_CONFIG_DIR).toBeUndefined();
  for (const stack of ["aws", "snowflake"] as const) {
    const env = envMap(buildLocalStackContainerSpec(baseInput({ stack, hostEnv })));
    expect(env.LS_AZURE_ENFORCE_RBAC).toBeUndefined();
  }
});

describe("resolveContainerName", () => {
  test("defaults to localstack-main and honors MAIN_CONTAINER_NAME", () => {
    expect(resolveContainerName({})).toBe("localstack-main");
    expect(resolveContainerName({ MAIN_CONTAINER_NAME: "my-ls" })).toBe("my-ls");
    expect(resolveContainerName({ LOCALSTACK_MAIN_CONTAINER_NAME: "ls2" })).toBe("ls2");
  });
});

describe("lstk container names", () => {
  // lstk's ContainerConfig.defaultName (internal/config/containers.go):
  // "localstack-{type}", or "localstack-{type}-{tag}" when the tag is not "latest".
  const lstk = { "cloud.localstack.lstk": "true" };

  test("recognizes lstk's latest names without a label", () => {
    expect(lstkContainerStack("localstack-aws")).toBe("aws");
    expect(lstkContainerStack("localstack-snowflake")).toBe("snowflake");
    expect(lstkContainerStack("localstack-azure")).toBe("azure");
  });

  test("recognizes a tagged name only with lstk's label", () => {
    expect(lstkContainerStack("localstack-aws-2026.4", lstk)).toBe("aws");
    expect(lstkContainerStack("localstack-snowflake-1.2.3", lstk)).toBe("snowflake");
    expect(lstkContainerStack("localstack-azure-2026.4", lstk)).toBe("azure");
    // LocalStack names Lambda containers after its own container, so the same shape
    // without lstk's label is not an emulator.
    expect(lstkContainerStack("localstack-aws-dev-lambda-fn-1234")).toBeUndefined();
    expect(lstkContainerStack("localstack-aws-2026.4")).toBeUndefined();
  });

  test("ignores names lstk does not derive", () => {
    for (const name of [
      "localstack-main",
      "localstack",
      "localstack-awsx",
      "localstack-aws-",
      "my-localstack-aws",
      "localstack-gcp",
    ]) {
      expect(lstkContainerStack(name, lstk)).toBeUndefined();
    }
  });

  test("ranks localstack-main, lstk's names by stack (latest first), then custom lstk names", () => {
    const containers: Array<[string, Record<string, string> | undefined]> = [
      ["my-ls", lstk],
      ["localstack-azure-2026.4", lstk],
      ["localstack-aws-2026.4", lstk],
      ["localstack-snowflake", undefined],
      ["localstack-aws", undefined],
      ["localstack-main", undefined],
      ["localstack-azure", undefined],
    ];
    const ranked = [...containers]
      .sort(([a, la], [b, lb]) => knownContainerNameRank(a, la)! - knownContainerNameRank(b, lb)!)
      .map(([name]) => name);
    expect(ranked).toEqual([
      "localstack-main",
      "localstack-aws",
      "localstack-aws-2026.4",
      "localstack-snowflake",
      "localstack-azure",
      "localstack-azure-2026.4",
      "my-ls",
    ]);
    expect(knownContainerNameRank("my-ls")).toBeUndefined();
    expect(knownContainerNameRank("localstack-main-lambda-fn-1234")).toBeUndefined();
    expect(knownContainerNameRank("localstack-aws-dev-lambda-fn-1234")).toBeUndefined();
  });
});

describe("isStackContainerName", () => {
  test("accepts localstack-main and the stack's labeled lstk names when nothing is configured", () => {
    const lstk = { "cloud.localstack.lstk": "true" };
    expect(isStackContainerName({}, "aws", "localstack-main")).toBe(true);
    expect(isStackContainerName({}, "aws", "localstack-aws", lstk)).toBe(true);
    expect(isStackContainerName({}, "snowflake", "localstack-snowflake", lstk)).toBe(true);
    // Without lstk's label, lstk did not create it (for example a compose service).
    expect(isStackContainerName({}, "aws", "localstack-aws")).toBe(false);
    expect(
      isStackContainerName({}, "aws", "localstack-aws-2026.4", { "cloud.localstack.lstk": "true" })
    ).toBe(true);
    expect(isStackContainerName({}, "aws", "localstack-aws-dev-lambda-fn-1234")).toBe(false);
    expect(isStackContainerName({}, "aws", "localstack-snowflake")).toBe(false);
    expect(isStackContainerName({}, "azure", "localstack-aws")).toBe(false);
  });

  test("accepts only the configured name when MAIN_CONTAINER_NAME is set", () => {
    const env = { MAIN_CONTAINER_NAME: " my-ls " };
    expect(isStackContainerName(env, "azure", "my-ls")).toBe(true);
    expect(isStackContainerName(env, "azure", "localstack-main")).toBe(false);
    expect(isStackContainerName(env, "azure", "localstack-azure")).toBe(false);
  });
});

describe("parseGatewayListen", () => {
  test("fills in the default bind IP for host-less entries", () => {
    expect(parseGatewayListen(":4566", "127.0.0.1")).toEqual([{ host: "127.0.0.1", port: 4566 }]);
  });

  test("parses multiple entries with explicit hosts", () => {
    expect(parseGatewayListen("127.0.0.1:4566,0.0.0.0:5000", "127.0.0.1")).toEqual([
      { host: "127.0.0.1", port: 4566 },
      { host: "0.0.0.0", port: 5000 },
    ]);
  });

  test("rejects invalid ports", () => {
    expect(() => parseGatewayListen("abc", "127.0.0.1")).toThrow(/Invalid GATEWAY_LISTEN/);
    expect(() => parseGatewayListen(":70000", "127.0.0.1")).toThrow(/1-65535/);
    expect(() => parseGatewayListen(":0", "127.0.0.1")).toThrow(/1-65535/);
    expect(() => parseGatewayListen(":-5", "127.0.0.1")).toThrow(/1-65535/);
  });

  test("parses IPv6 entries bracket-aware (lastIndexOf would split the address)", () => {
    expect(parseGatewayListen("[::1]:4566", "127.0.0.1")).toEqual([{ host: "::1", port: 4566 }]);
    // host-only IPv6 gets the default gateway port
    expect(parseGatewayListen("[::1]", "127.0.0.1")).toEqual([{ host: "::1", port: 4566 }]);
  });

  test("rejects an all-empty value", () => {
    expect(() => parseGatewayListen(" , ,", "127.0.0.1")).toThrow(/no host:port entries/);
  });
});

describe("resolveVolume", () => {
  test("host darwin defaults to the CLI-identical caches path", () => {
    expect(
      resolveVolume({ hostEnv: {}, isInDocker: false, platform: "darwin", homedir: "/Users/me" })
    ).toEqual({ type: "bind", source: "/Users/me/Library/Caches/localstack/volume" });
  });

  test("host linux honors XDG_CACHE_HOME when absolute", () => {
    expect(
      resolveVolume({
        hostEnv: { XDG_CACHE_HOME: "/custom/cache" },
        isInDocker: false,
        platform: "linux",
        homedir: "/home/me",
      })
    ).toEqual({ type: "bind", source: "/custom/cache/localstack/volume" });
    expect(
      resolveVolume({ hostEnv: {}, isInDocker: false, platform: "linux", homedir: "/home/me" })
    ).toEqual({ type: "bind", source: "/home/me/.cache/localstack/volume" });
  });

  test("host windows builds a forward-slash LOCALAPPDATA path", () => {
    expect(
      resolveVolume({
        hostEnv: { LOCALAPPDATA: "C:\\Users\\me\\AppData\\Local" },
        isInDocker: false,
        platform: "win32",
        homedir: "C:\\Users\\me",
      })
    ).toEqual({ type: "bind", source: "C:/Users/me/AppData/Local/cache/localstack/volume" });
  });

  test("host windows collapses a trailing backslash in LOCALAPPDATA (no double slash)", () => {
    expect(
      resolveVolume({
        hostEnv: { LOCALAPPDATA: "C:\\Users\\me\\AppData\\Local\\" },
        isInDocker: false,
        platform: "win32",
        homedir: "C:\\Users\\me",
      })
    ).toEqual({ type: "bind", source: "C:/Users/me/AppData/Local/cache/localstack/volume" });
  });

  test("explicit LOCALSTACK_VOLUME_DIR always wins", () => {
    expect(
      resolveVolume({
        hostEnv: { LOCALSTACK_VOLUME_DIR: "/data/ls" },
        isInDocker: true,
        platform: "linux",
        homedir: "/root",
      })
    ).toEqual({ type: "bind", source: "/data/ls" });
  });

  test("in docker: legacy XDG_CACHE_HOME keeps pre-migration DooD state", () => {
    expect(
      resolveVolume({
        hostEnv: { XDG_CACHE_HOME: "/Users/me/.localstack-mcp" },
        isInDocker: true,
        platform: "linux",
        homedir: "/root",
      })
    ).toEqual({ type: "bind", source: "/Users/me/.localstack-mcp/localstack/volume" });
  });

  test("in docker without hints: named volume (no host-path guessing)", () => {
    expect(
      resolveVolume({ hostEnv: {}, isInDocker: true, platform: "linux", homedir: "/root" })
    ).toEqual({ type: "volume", name: "localstack-mcp" });
  });
});

describe("detectAiAgent", () => {
  test("maps agent marker env vars like the CLI", () => {
    expect(detectAiAgent({ CLAUDECODE: "1" })).toBe("claude-code");
    expect(detectAiAgent({ CURSOR_TRACE_ID: "x" })).toBe("cursor");
    expect(detectAiAgent({})).toBeUndefined();
  });
});

describe("buildLocalStackContainerSpec", () => {
  test("publishes 4566 + 443 + the 51-port service range (53 total) on 127.0.0.1 by default", () => {
    const spec = buildLocalStackContainerSpec(baseInput());
    const keys = Object.keys(spec.HostConfig.PortBindings);
    expect(keys).toHaveLength(53);
    expect(spec.HostConfig.PortBindings["4566/tcp"]).toEqual([
      { HostIp: "127.0.0.1", HostPort: "4566" },
    ]);
    expect(spec.HostConfig.PortBindings["443/tcp"]).toEqual([
      { HostIp: "127.0.0.1", HostPort: "443" },
    ]);
    expect(spec.HostConfig.PortBindings["4510/tcp"]).toBeDefined();
    expect(spec.HostConfig.PortBindings["4560/tcp"]).toBeDefined();
    expect(Object.keys(spec.ExposedPorts)).toHaveLength(53);
  });

  test("binds to 0.0.0.0 when the server runs inside Docker (DooD reachability)", () => {
    const spec = buildLocalStackContainerSpec(baseInput({ isInDocker: true }));
    expect(spec.HostConfig.PortBindings["4566/tcp"][0].HostIp).toBe("0.0.0.0");
    expect(spec.HostConfig.PortBindings["443/tcp"][0].HostIp).toBe("0.0.0.0");
  });

  test("a recreate keeps the original container's labels", () => {
    const spec = buildLocalStackContainerSpec(
      baseInput({ labelsOverride: { "cloud.localstack.lstk": "true" } })
    );
    expect(spec.Labels).toEqual({ "cloud.localstack.lstk": "true" });
    expect(buildLocalStackContainerSpec(baseInput()).Labels).toBeUndefined();
  });

  test("LOCALSTACK_PORT changes only the host side of the gateway mapping", () => {
    const spec = buildLocalStackContainerSpec(baseInput({ hostEnv: { LOCALSTACK_PORT: "4567" } }));
    expect(spec.HostConfig.PortBindings["4566/tcp"]).toEqual([
      { HostIp: "127.0.0.1", HostPort: "4567" },
    ]);
    expect(envMap(spec).GATEWAY_LISTEN).toBe(":4566,:443");
    expect(envMap(spec).LOCALSTACK_PORT).toBeUndefined();
  });

  test("GATEWAY_LISTEN skips the implicit 443 and strips the default host in container env", () => {
    const spec = buildLocalStackContainerSpec(
      baseInput({ hostEnv: { GATEWAY_LISTEN: "127.0.0.1:4566" } })
    );
    expect(spec.HostConfig.PortBindings["443/tcp"]).toBeUndefined();
    expect(spec.HostConfig.PortBindings["4566/tcp"]).toEqual([
      { HostIp: "127.0.0.1", HostPort: "4566" },
    ]);
    // Forwarding "127.0.0.1:4566" verbatim would make the gateway bind the
    // container's loopback — must be host-stripped exactly like the CLI does.
    expect(envMap(spec).GATEWAY_LISTEN).toBe(":4566");
  });

  test("GATEWAY_LISTEN keeps non-default hosts in the container env (CLI parity)", () => {
    const spec = buildLocalStackContainerSpec(
      baseInput({ hostEnv: { GATEWAY_LISTEN: "0.0.0.0:5000" } })
    );
    expect(spec.HostConfig.PortBindings["5000/tcp"]).toEqual([
      { HostIp: "0.0.0.0", HostPort: "5000" },
    ]);
    expect(envMap(spec).GATEWAY_LISTEN).toBe("0.0.0.0:5000");
  });

  test("EXTERNAL_SERVICE_PORTS overrides move both the published range and the env", () => {
    const spec = buildLocalStackContainerSpec(
      baseInput({
        hostEnv: { EXTERNAL_SERVICE_PORTS_START: "4600", EXTERNAL_SERVICE_PORTS_END: "4610" },
      })
    );
    expect(spec.HostConfig.PortBindings["4600/tcp"]).toBeDefined();
    expect(spec.HostConfig.PortBindings["4610/tcp"]).toBeDefined();
    expect(spec.HostConfig.PortBindings["4510/tcp"]).toBeUndefined();
    expect(envMap(spec).EXTERNAL_SERVICE_PORTS_START).toBe("4600");
    expect(envMap(spec).EXTERNAL_SERVICE_PORTS_END).toBe("4610");
  });

  test("rejects invalid EXTERNAL_SERVICE_PORTS / LOCALSTACK_PORT rather than emitting bad bindings", () => {
    expect(() =>
      buildLocalStackContainerSpec(
        baseInput({
          hostEnv: { EXTERNAL_SERVICE_PORTS_START: "-5", EXTERNAL_SERVICE_PORTS_END: "10" },
        })
      )
    ).toThrow(/EXTERNAL_SERVICE_PORTS/);
    expect(() =>
      buildLocalStackContainerSpec(
        baseInput({
          hostEnv: { EXTERNAL_SERVICE_PORTS_START: "5000", EXTERNAL_SERVICE_PORTS_END: "4000" },
        })
      )
    ).toThrow(/EXTERNAL_SERVICE_PORTS/);
    expect(() =>
      buildLocalStackContainerSpec(
        baseInput({
          hostEnv: { EXTERNAL_SERVICE_PORTS_START: "1", EXTERNAL_SERVICE_PORTS_END: "65000" },
        })
      )
    ).toThrow(/more than/);
    expect(() =>
      buildLocalStackContainerSpec(baseInput({ hostEnv: { LOCALSTACK_PORT: "abc" } }))
    ).toThrow(/LOCALSTACK_PORT/);
  });

  test("binds the service range to the GATEWAY_LISTEN host (CLI parity)", () => {
    const spec = buildLocalStackContainerSpec(
      baseInput({ hostEnv: { GATEWAY_LISTEN: "0.0.0.0:4566" } })
    );
    // all published ports, not just the gateway, use the listener's host
    expect(spec.HostConfig.PortBindings["4510/tcp"]).toEqual([
      { HostIp: "0.0.0.0", HostPort: "4510" },
    ]);
  });

  test("dedupes duplicate bindings and skips service ports a gateway entry already claims", () => {
    // GATEWAY_LISTEN inside the service range must not double-bind 4510 (the CLI deduped).
    const spec = buildLocalStackContainerSpec(baseInput({ hostEnv: { GATEWAY_LISTEN: ":4510" } }));
    expect(spec.HostConfig.PortBindings["4510/tcp"]).toHaveLength(1);
    // a repeated entry collapses to one binding
    const dup = buildLocalStackContainerSpec(
      baseInput({ hostEnv: { GATEWAY_LISTEN: ":4566,:4566" } })
    );
    expect(dup.HostConfig.PortBindings["4566/tcp"]).toHaveLength(1);
  });

  test("in-docker relative XDG_CACHE_HOME falls back to the named volume", () => {
    const spec = buildLocalStackContainerSpec(
      baseInput({
        isInDocker: true,
        volume: resolveVolume({
          hostEnv: { XDG_CACHE_HOME: "relative/cache" },
          isInDocker: true,
          platform: "linux",
          homedir: "/root",
        }),
      })
    );
    expect(spec.HostConfig.Mounts[0]).toEqual({
      Type: "volume",
      Source: "localstack-mcp",
      Target: "/var/lib/localstack",
    });
  });

  test("env layering: shortlist < LOCALSTACK_* < envVars < reserved", () => {
    const spec = buildLocalStackContainerSpec(
      baseInput({
        hostEnv: {
          DEBUG: "0",
          LOCALSTACK_DEBUG: "0",
          SERVICES: "s3,sqs",
          LOCALSTACK_HOSTNAME: "host.docker.internal", // client-only: never forwarded
          LOCALSTACK_PORT: "4566", // client-only
          LOCALSTACK_AUTH_TOKEN: "ls-host-env-token", // reserved key wins
          LOCALSTACK_IMAGE_NAME: "custom/image:1", // image selector, not runtime config
          PROVIDER_OVERRIDE_S3: "v2",
          UNRELATED_VAR: "nope",
        },
        envVars: { DEBUG: "1", PERSISTENCE: "1" },
        authToken: "ls-real-token",
      })
    );
    const env = envMap(spec);
    expect(env.DEBUG).toBe("1"); // envVars beat host env
    expect(env.PERSISTENCE).toBe("1");
    expect(env.SERVICES).toBe("s3,sqs");
    expect(env.PROVIDER_OVERRIDE_S3).toBe("v2");
    expect(env.LOCALSTACK_HOSTNAME).toBeUndefined();
    expect(env.LOCALSTACK_PORT).toBeUndefined();
    expect(env.LOCALSTACK_IMAGE_NAME).toBeUndefined();
    expect(env.UNRELATED_VAR).toBeUndefined();
    expect(env.LOCALSTACK_AUTH_TOKEN).toBe("ls-real-token");
    expect(env.MAIN_CONTAINER_NAME).toBe("localstack-main");
    expect(env.DOCKER_HOST).toBe("unix:///var/run/docker.sock");
    expect(env.LOCALSTACK_CLIENT_NAME).toBe("localstack-mcp-server");
    expect(env.LOCALSTACK_CLIENT_VERSION).toBe("0.5.0");
    // envVars set DEBUG unprefixed, so the LOCALSTACK_DEBUG alias must be dropped or
    // the container entrypoint would re-export it and clobber our value at runtime.
    expect(env.LOCALSTACK_DEBUG).toBeUndefined();
  });

  test("strips LOCALSTACK_ aliases of reserved keys so the entrypoint can't override them", () => {
    // The container entrypoint re-exports LOCALSTACK_X -> X; a host-set
    // LOCALSTACK_GATEWAY_LISTEN / LOCALSTACK_MAIN_CONTAINER_NAME / etc. would otherwise
    // silently win over the values the builder computed.
    const spec = buildLocalStackContainerSpec(
      baseInput({
        hostEnv: {
          LOCALSTACK_GATEWAY_LISTEN: "127.0.0.1:9999",
          LOCALSTACK_EXTERNAL_SERVICE_PORTS_START: "6000",
          LOCALSTACK_EXTERNAL_SERVICE_PORTS_END: "6010",
          LOCALSTACK_DOCKER_HOST: "tcp://evil:2375",
        },
      })
    );
    const env = envMap(spec);
    // Note: LOCALSTACK_EXTERNAL_SERVICE_PORTS_* IS consumed to compute the range, so
    // the published range reflects it — but the prefixed alias is not forwarded.
    expect(env.LOCALSTACK_GATEWAY_LISTEN).toBeUndefined();
    expect(env.LOCALSTACK_EXTERNAL_SERVICE_PORTS_START).toBeUndefined();
    expect(env.LOCALSTACK_EXTERNAL_SERVICE_PORTS_END).toBeUndefined();
    expect(env.LOCALSTACK_DOCKER_HOST).toBeUndefined();
    expect(env.DOCKER_HOST).toBe("unix:///var/run/docker.sock");
    // the range override was still honored (consumed before the alias was stripped)
    expect(spec.HostConfig.PortBindings["6000/tcp"]).toBeDefined();
    expect(env.EXTERNAL_SERVICE_PORTS_START).toBe("6000");
  });

  test("uses structured Mounts (bind + docker socket) — no Binds strings", () => {
    const spec = buildLocalStackContainerSpec(baseInput());
    expect(spec.HostConfig.Mounts).toEqual([
      {
        Type: "bind",
        Source: "/home/user/.cache/localstack/volume",
        Target: "/var/lib/localstack",
      },
      { Type: "bind", Source: "/var/run/docker.sock", Target: "/var/run/docker.sock" },
    ]);
    expect((spec.HostConfig as any).Binds).toBeUndefined();
  });

  test("named volume mount for DooD", () => {
    const spec = buildLocalStackContainerSpec(
      baseInput({ isInDocker: true, volume: { type: "volume", name: "localstack-mcp" } })
    );
    expect(spec.HostConfig.Mounts[0]).toEqual({
      Type: "volume",
      Source: "localstack-mcp",
      Target: "/var/lib/localstack",
    });
  });

  test("honors DOCKER_SOCK for the socket mount source (normalized like other binds)", () => {
    const spec = buildLocalStackContainerSpec(
      baseInput({ hostEnv: { DOCKER_SOCK: "/run/user/1000/docker.sock" } })
    );
    expect(spec.HostConfig.Mounts[1].Source).toBe("/run/user/1000/docker.sock");
    expect(envMap(spec).DOCKER_HOST).toBe("unix:///var/run/docker.sock");

    const windowsy = buildLocalStackContainerSpec(
      baseInput({ hostEnv: { DOCKER_SOCK: "C:\\ProgramData\\docker.sock" } })
    );
    expect(windowsy.HostConfig.Mounts[1].Source).toBe("C:/ProgramData/docker.sock");
  });

  test("MAIN_DOCKER_NETWORK becomes NetworkMode and is forwarded as env", () => {
    const spec = buildLocalStackContainerSpec(
      baseInput({ hostEnv: { MAIN_DOCKER_NETWORK: "ls-net" } })
    );
    expect(spec.HostConfig.NetworkMode).toBe("ls-net");
    expect(envMap(spec).MAIN_DOCKER_NETWORK).toBe("ls-net");
    const withoutNetwork = buildLocalStackContainerSpec(baseInput());
    expect(withoutNetwork.HostConfig.NetworkMode).toBeUndefined();
  });

  test("AutoRemove is set (CLI --rm parity)", () => {
    expect(buildLocalStackContainerSpec(baseInput()).HostConfig.AutoRemove).toBe(true);
  });

  test("snowflake stack: snowflake image, same container name", () => {
    const spec = buildLocalStackContainerSpec(baseInput({ stack: "snowflake" }));
    expect(spec.Image).toBe("localstack/snowflake:latest");
    expect(spec.name).toBe("localstack-main");
  });

  test("restart recreation can pin the original image and name", () => {
    const spec = buildLocalStackContainerSpec(
      baseInput({
        imageOverride: "localstack/localstack-pro:3.9",
        containerNameOverride: "localstack-aws",
      })
    );
    expect(spec.Image).toBe("localstack/localstack-pro:3.9");
    expect(spec.name).toBe("localstack-aws");
    expect(envMap(spec).MAIN_CONTAINER_NAME).toBe("localstack-aws");
  });

  test("tags agent-driven starts with AI_AGENT like the CLI", () => {
    const spec = buildLocalStackContainerSpec(baseInput({ hostEnv: { CLAUDECODE: "1" } }));
    expect(envMap(spec).AI_AGENT).toBe("claude-code");
  });
});

describe("stackFromImage", () => {
  const { stackFromImage } = jest.requireActual("./container-spec.logic");

  test("classifies snowflake and aws images, including mirrors and digests", () => {
    expect(stackFromImage("localstack/snowflake:latest")).toBe("snowflake");
    expect(stackFromImage("registry.corp/localstack/snowflake@sha256:abc")).toBe("snowflake");
    expect(stackFromImage("localstack/localstack-pro:latest")).toBe("aws");
    expect(stackFromImage("localstack/localstack:4.5")).toBe("aws");
    expect(stackFromImage(undefined)).toBeUndefined();
  });
});
