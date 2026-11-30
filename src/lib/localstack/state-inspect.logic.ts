import { ResponseBuilder } from "../../core/response-builder";
import { escapeText } from "../iam/iam-explain.logic";

/**
 * `GET /_localstack/resources` (optionally `?services=s3,sqs`) lists the resources deployed in the running
 * LocalStack. It is undocumented (see "Gaps in LocalStack" in AGENTS.md); this describes what it returns, from
 * observed responses: `application/x-ndjson`, one JSON object per line, each mapping one resource type to its
 * resources. A type with no resources is left out.
 *
 *   {"AWS::S3::Bucket": [{"region_name": "global", "account_id": "000000000000",
 *                         "resource_type": "AWS::S3::Bucket", "id": "my-bucket"}]}
 *
 * `region_name` is `global` for global resource types such as S3 buckets and IAM roles.
 */
export interface DeployedResource {
  resource_type: string;
  id: string;
  region_name: string;
  account_id: string;
}

export function resourcesQuery(services: string[]): string {
  return services.length ? `?services=${encodeURIComponent(services.join(","))}` : "";
}

export function parseResourcesNdjson(body: string): DeployedResource[] {
  const resources: DeployedResource[] = [];
  for (const [index, line] of body.split(/\r?\n/).entries()) {
    if (!line.trim()) continue;
    let row: unknown;
    try {
      row = JSON.parse(line);
    } catch {
      throw new Error(`line ${index + 1} of the resources stream is not JSON`);
    }
    if (!row || typeof row !== "object" || Array.isArray(row)) {
      throw new Error(`line ${index + 1} of the resources stream is not a JSON object`);
    }
    for (const [type, entries] of Object.entries(row)) {
      if (!Array.isArray(entries)) continue;
      for (const entry of entries) {
        if (!entry || typeof entry !== "object") continue;
        const e = entry as Partial<Record<keyof DeployedResource, unknown>>;
        resources.push({
          resource_type: String(e.resource_type ?? type),
          id: String(e.id ?? ""),
          region_name: String(e.region_name ?? ""),
          account_id: String(e.account_id ?? ""),
        });
      }
    }
  }
  return resources;
}

const cell = (value: string) => escapeText(value) || "-";

export function formatInspectResult(resources: DeployedResource[], services: string[]) {
  const scope = services.length
    ? `\n\n**Services:** ${services.map((service) => cell(service)).join(", ")}`
    : "";
  if (resources.length === 0) {
    return ResponseBuilder.markdown(
      `## LocalStack State Inspect${scope}\n\nNo deployed resources found.`
    );
  }

  const sorted = [...resources].sort(
    (a, b) =>
      a.resource_type.localeCompare(b.resource_type) ||
      a.account_id.localeCompare(b.account_id) ||
      a.region_name.localeCompare(b.region_name) ||
      a.id.localeCompare(b.id)
  );
  const rows = sorted.map(
    (r) =>
      `| ${cell(r.resource_type)} | ${cell(r.id)} | ${cell(r.region_name)} | ${cell(r.account_id)} |`
  );
  return ResponseBuilder.markdown(
    [
      `## LocalStack State Inspect${scope}`,
      "",
      `**Deployed resources:** ${resources.length}`,
      "",
      "| Type | ID | Region | Account |",
      "|------|----|--------|---------|",
      ...rows,
      "",
      "Lists the resources LocalStack can enumerate through Cloud Control. Use `export` for the full service state.",
    ].join("\n")
  );
}
