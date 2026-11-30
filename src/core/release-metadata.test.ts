import fs from "fs";
import path from "path";

// The MCP registry (server.json), the Claude Desktop extension (manifest.json) and npm
// (package.json) must describe the same release. .github/workflows/mcp-registry.yml publishes
// server.json on every release tag and fails if these disagree; this catches it on the PR.

const ROOT = path.resolve(__dirname, "../..");
const json = (file: string) => JSON.parse(fs.readFileSync(path.join(ROOT, file), "utf8"));

describe("release metadata", () => {
  const pkg = json("package.json");
  const server = json("server.json");
  const manifest = json("manifest.json");

  it("carries package.json's version in server.json and manifest.json", () => {
    expect({
      server: server.version,
      serverPackage: server.packages[0].version,
      manifest: manifest.version,
    }).toEqual({ server: pkg.version, serverPackage: pkg.version, manifest: pkg.version });
  });

  it("names the npm package the registry verifies", () => {
    expect(server.name).toBe(pkg.mcpName);
    expect(server.packages[0]).toMatchObject({
      registryType: "npm",
      identifier: pkg.name,
      transport: { type: "stdio" },
    });
  });

  it("uses the registry's current schema and its description limit", () => {
    expect(server.$schema).toBe(
      "https://static.modelcontextprotocol.io/schemas/2025-12-11/server.schema.json"
    );
    expect(server.description.length).toBeLessThanOrEqual(100);
    expect(server.repository.url).toBe(pkg.repository.url);
  });
});
