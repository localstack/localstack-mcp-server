import { z } from "zod";
import { type ToolMetadata, type InferSchema } from "xmcp";
import { runCommand, stripAnsiCodes } from "../core/command-runner";
import path from "path";
import fs from "fs";
import { runPreflights, requireAuthToken, requireLocalStackRunning } from "../core/preflight";
import { checkLstkAwsDependencies, lstkAwsErrorText, runLstkAws } from "../lib/aws/lstk-aws";
import {
  checkDependencies,
  validateVariables,
  parseTerraformOutputs,
  parseCdkOutputs,
} from "../lib/deployment/deployment-utils";
import { type DeploymentEvent } from "../lib/deployment/deployment-utils";
import { formatDeploymentReport } from "../lib/deployment/deployment-reporter";
import { ResponseBuilder } from "../core/response-builder";
import { withToolAnalytics } from "../core/analytics";
import { buildIacCliEnv } from "../core/localstack-env";
import { runLstkDetect } from "../lib/deployment/lstk-detect";
import {
  describeDetectCommand,
  describeMatch,
  renderDetectReport,
  renderSupportSummary,
  resolveDeployTarget,
  samBuildTemplate,
  type DetectOutcome,
} from "../lib/deployment/lstk-detect.logic";
import { codeFence, codeSpan, escapeText } from "../lib/iam/iam-explain.logic";

// Define the schema for tool parameters
export const schema = {
  action: z
    .enum(["deploy", "destroy", "create-stack", "delete-stack", "detect"])
    .describe(
      "The action to perform: 'deploy'/'destroy' for CDK, Terraform or SAM/CloudFormation projects, 'create-stack'/'delete-stack' for a single CloudFormation template, or 'detect' to check a project before deploying it: which IaC tool it uses and whether LocalStack and your license support its resources (nothing is deployed)."
    ),
  projectType: z
    .enum(["cdk", "terraform", "sam", "auto"])
    .default("auto")
    .describe(
      "The type of project for 'deploy'/'destroy'. 'auto' (default) lets lstk detect it. Specify 'cdk', 'terraform', or 'sam' (also for plain CloudFormation templates) to override."
    ),
  directory: z
    .string()
    .optional()
    .describe(
      "The required path to the project directory containing your infrastructure-as-code files."
    ),
  unsupported: z
    .boolean()
    .optional()
    .describe(
      "Only for 'detect': list every resource LocalStack does not support or your license does not include, with its type and location."
    ),
  variables: z
    .record(z.string(), z.string())
    .optional()
    .describe(
      "Key-value pairs for parameterization. Used for Terraform variables (-var) or CDK context (-c)."
    ),
  stackName: z
    .string()
    .optional()
    .describe(
      "The stack name used by CloudFormation and SAM. Required for 'create-stack'/'delete-stack' actions, and optional for SAM deploy/destroy (defaults can be inferred)."
    ),
  templatePath: z
    .string()
    .optional()
    .describe(
      "The local template file path used by CloudFormation and SAM. Required for 'create-stack' if not discoverable from 'directory', and optional for SAM as a template override."
    ),
  s3Bucket: z
    .string()
    .optional()
    .describe("S3 bucket name used by SAM deployments. If omitted, SAM can use --resolve-s3."),
  resolveS3: z
    .boolean()
    .optional()
    .describe("For SAM deployments, whether to use --resolve-s3 when no s3Bucket is provided."),
  saveParams: z
    .boolean()
    .optional()
    .describe(
      "For SAM deployments, whether to persist resolved parameters to samconfig.toml using --save-params."
    ),
};

// Define tool metadata
export const metadata: ToolMetadata = {
  name: "localstack-deployer",
  description:
    "Deploys or destroys AWS infrastructure on LocalStack using CDK, Terraform, or SAM/CloudFormation, or checks a project before deploying it ('detect': which IaC tool it uses, and which resources LocalStack or your license does not support).",
  annotations: {
    title: "LocalStack Deployer",
    readOnlyHint: false,
    destructiveHint: true,
    idempotentHint: false,
  },
};

// Tool implementation
export default async function localstackDeployer({
  action,
  projectType,
  directory,
  unsupported,
  variables,
  stackName,
  templatePath,
  s3Bucket,
  resolveS3,
  saveParams,
}: InferSchema<typeof schema>) {
  return withToolAnalytics(
    "localstack-deployer",
    {
      action,
      projectType,
      directory,
      unsupported,
      stackName,
      templatePath,
      variables,
      s3Bucket,
      resolveS3,
      saveParams,
    },
    async () => {
      const preflightError = await runPreflights([requireAuthToken(), requireLocalStackRunning()]);
      if (preflightError) return preflightError;

      if (unsupported !== undefined && action !== "detect") {
        return ResponseBuilder.error(
          "Invalid Parameter",
          "The parameter 'unsupported' applies only to action 'detect'."
        );
      }

      if (action === "detect") {
        const ignored = Object.entries({
          projectType: projectType && projectType !== "auto" ? projectType : undefined,
          variables,
          stackName,
          templatePath,
          s3Bucket,
          resolveS3,
          saveParams,
        })
          .filter(([, value]) => value !== undefined)
          .map(([name]) => name);
        if (ignored.length > 0) {
          return ResponseBuilder.error(
            "Invalid Parameter",
            `Action 'detect' takes only 'directory' and 'unsupported'; remove ${ignored
              .map((name) => `'${name}'`)
              .join(", ")}.`
          );
        }
        if (!directory) {
          return ResponseBuilder.error(
            "Missing Parameter",
            "The parameter 'directory' is required for action 'detect'."
          );
        }
        const directoryError = await checkProjectDirectory(directory);
        if (directoryError) return directoryError;

        const wantUnsupported = unsupported ?? false;
        const outcome = await runLstkDetect(path.resolve(directory), wantUnsupported);
        if (!outcome.ok) return detectError(outcome);
        return ResponseBuilder.markdown(
          renderDetectReport(outcome.data, {
            command: describeDetectCommand(directory, wantUnsupported),
            unsupported: wantUnsupported,
          })
        );
      }

      // The stack name becomes an AWS CLI argument: hold it to CloudFormation's naming rule (or a
      // stack ARN), so it can never read as an option.
      if ((action === "create-stack" || action === "delete-stack") && stackName === "help") {
        return ResponseBuilder.error(
          "Invalid Stack Name",
          "The stack name 'help' cannot be used: lstk reads it as a request for the AWS CLI's help. Choose another name."
        );
      }
      if (
        (action === "create-stack" || action === "delete-stack") &&
        stackName &&
        !/^[A-Za-z][A-Za-z0-9-]{0,127}$/.test(stackName) &&
        !/^arn:[\w-]+:cloudformation:[\w-]+:\d{12}:stack\/[A-Za-z][A-Za-z0-9-]*\/[\w-]+$/.test(
          stackName
        )
      ) {
        return ResponseBuilder.error(
          "Invalid Stack Name",
          `'${stackName}' is not a CloudFormation stack name: it must start with a letter and contain only letters, digits and hyphens (at most 128 characters), or be a stack ARN.`
        );
      }

      if (action === "create-stack") {
        if (!stackName) {
          return ResponseBuilder.error(
            "Missing Parameter",
            "The parameter 'stackName' is required for action 'create-stack'."
          );
        }
        let resolvedTemplatePath = templatePath;
        if (!resolvedTemplatePath) {
          if (!directory) {
            return ResponseBuilder.error(
              "Missing Parameter",
              "Provide 'templatePath' or a 'directory' containing a single .yaml/.yml CloudFormation template."
            );
          }
          try {
            const files = await fs.promises.readdir(directory);
            const yamlFiles = files.filter((f) => f.endsWith(".yaml") || f.endsWith(".yml"));
            if (yamlFiles.length === 0) {
              return ResponseBuilder.error(
                "Template Not Found",
                `No .yaml/.yml template found in directory '${directory}'.`
              );
            }
            if (yamlFiles.length > 1) {
              return ResponseBuilder.error(
                "Multiple Templates Found",
                `Multiple .yaml/.yml templates found in '${directory}'. Please specify 'templatePath'.\n\nFound:\n${yamlFiles
                  .map((f) => `- ${f}`)
                  .join("\n")}`
              );
            }
            resolvedTemplatePath = path.join(directory, yamlFiles[0]);
          } catch (err) {
            const message = err instanceof Error ? err.message : String(err);
            return ResponseBuilder.error(
              "Directory Read Error",
              `Failed to read directory '${directory}'. ${message}`
            );
          }
        }

        const absoluteTemplatePath = path.resolve(resolvedTemplatePath);
        try {
          await fs.promises.access(absoluteTemplatePath, fs.constants.R_OK);
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          return ResponseBuilder.error(
            "Template Read Error",
            `Failed to read template file at '${resolvedTemplatePath}'. ${message}`
          );
        }

        return runCloudFormation(
          [
            "cloudformation",
            "create-stack",
            "--stack-name",
            stackName,
            "--template-body",
            `file://${absoluteTemplatePath}`,
          ],
          "create-stack",
          `Stack '${stackName}' creation initiated.\n\nTip: Use the 'localstack-aws-client' tool with 'cloudformation describe-stacks' to monitor stack status and wait for CREATE_COMPLETE.`
        );
      }

      if (action === "delete-stack") {
        if (!stackName) {
          return ResponseBuilder.error(
            "Missing Parameter",
            "The parameter 'stackName' is required for action 'delete-stack'."
          );
        }
        return runCloudFormation(
          ["cloudformation", "delete-stack", "--stack-name", stackName],
          "delete-stack",
          `Stack '${stackName}' deletion initiated.\n\nTip: Use the 'localstack-aws-client' tool with 'cloudformation describe-stacks' to monitor deletion status until DELETE_COMPLETE.`
        );
      }

      let resolvedProjectType: "cdk" | "terraform" | "sam";

      try {
        if (!directory) {
          return ResponseBuilder.error(
            "Missing Parameter",
            "The parameter 'directory' is required for actions 'deploy' and 'destroy'."
          );
        }
        const nonNullDirectory = directory as string;

        const directoryError = await checkProjectDirectory(nonNullDirectory);
        if (directoryError) return directoryError;

        // Step 1: lstk scans the project. With 'auto' it decides the project type; for 'deploy' its
        // findings (resources LocalStack or the license does not cover) head every answer, so an
        // agent sees them whether or not the deployment gets far.
        let projectDirectory = nonNullDirectory;
        let detectedTemplate: string | undefined;
        let supportNotice = "";
        const needsDetect = projectType === "auto" || action === "deploy";
        const outcome = needsDetect
          ? await runLstkDetect(path.resolve(nonNullDirectory), action === "deploy")
          : undefined;
        if (outcome?.ok && action === "deploy") supportNotice = renderSupportSummary(outcome.data);
        const withNotice = (response: ReturnType<typeof ResponseBuilder.error>) => {
          if (supportNotice) response.content[0].text += `\n\n${supportNotice}`;
          return response;
        };

        if (projectType === "auto") {
          if (!outcome!.ok) return detectError(outcome!);
          const target = resolveDeployTarget(outcome!.data);

          if (target.kind === "multiple") {
            return withNotice(
              ResponseBuilder.error(
                "Ambiguous Project Type",
                `lstk found more than one infrastructure project in ${codeSpan(directory)}:

${target.matches.map((m) => `- ${describeMatch(m)}`).join("\n")}

Specify the one to ${action} with \`projectType\` ('cdk', 'terraform' or 'sam').`
              )
            );
          }
          if (target.kind === "none") {
            return ResponseBuilder.error(
              "No Infrastructure Project Found",
              `lstk found no Terraform, CDK or SAM/CloudFormation project in ${codeSpan(directory)}.${
                target.reason ? `\n\nlstk: ${escapeText(target.reason)}` : ""
              }

Check the directory path, or specify \`projectType\` explicitly.`
            );
          }

          resolvedProjectType = target.type;
          projectDirectory = path.join(nonNullDirectory, target.path || ".");
          detectedTemplate = samBuildTemplate(target.template);
        } else {
          // An explicit type: lstk's scan only informs, so a failed scan does not stop the deploy.
          resolvedProjectType = projectType as "cdk" | "terraform" | "sam";
        }

        // Check Dependencies
        const dependencyCheck = await checkDependencies(resolvedProjectType);
        if (!dependencyCheck.isAvailable) {
          return withNotice(
            ResponseBuilder.error("Dependency Not Available", dependencyCheck.errorMessage!)
          );
        }

        // Security Validation
        const validationErrors = validateVariables(variables);
        if (validationErrors.length > 0) {
          return ResponseBuilder.error(
            "Security Violation Detected",
            `🛡️ **Security Violation Detected**

Command injection attempt prevented. The following issues were found:

${validationErrors.map((error) => `- ${error}`).join("\n")}

Please review your variables and ensure they don't contain shell metacharacters or invalid identifiers.`
          );
        }

        // Execute Commands Based on Project Type and Action
        return await executeDeploymentCommands(
          resolvedProjectType,
          action,
          projectDirectory,
          variables,
          {
            stackName,
            templatePath,
            detectedTemplatePath: detectedTemplate,
            s3Bucket,
            resolveS3,
            saveParams,
          },
          supportNotice
        );
      } catch (error) {
        const errorMessage = error instanceof Error ? error.message : String(error);
        return ResponseBuilder.error(
          "Deployment Error",
          `An unexpected error occurred: ${errorMessage}

Please check the directory path and ensure all prerequisites are met.`
        );
      }
    }
  );
}

/**
 * Checks the project directory up front; a missing cwd otherwise surfaces as a misleading
 * "spawn lstk ENOENT". The hint differs by run mode (Docker vs npx).
 */
async function checkProjectDirectory(directory: string) {
  const resolvedDir = path.resolve(directory);
  const dirExists = await fs.promises
    .stat(resolvedDir)
    .then((s) => s.isDirectory())
    .catch(() => false);
  if (dirExists) return null;
  return ResponseBuilder.error(
    "Project Directory Not Found",
    fs.existsSync("/.dockerenv")
      ? `The directory ${codeSpan(resolvedDir)} was not found inside the container. Bind-mount your project at the same absolute path (${codeSpan(`-v ${resolvedDir}:${resolvedDir}`)}) and pass that path as 'directory'.`
      : `The directory ${codeSpan(resolvedDir)} was not found. Please check the path and try again.`
  );
}

/** An error lstk reported for `deploy detect`, with the commands it suggests */
function detectError(outcome: Extract<DetectOutcome, { ok: false }>) {
  if (outcome.code === "LSTK_NOT_INSTALLED") {
    return ResponseBuilder.error("Dependency Not Available", outcome.message);
  }
  const actions = outcome.actions.filter((a) => a.command).map((a) => `- ${codeSpan(a.command)}`);
  return ResponseBuilder.error(
    `lstk deploy detect failed (${escapeText(outcome.code)})`,
    (outcome.message.includes("\n") ? codeFence(outcome.message) : escapeText(outcome.message)) +
      (actions.length ? `\n\nSuggested by lstk:\n${actions.join("\n")}` : "")
  );
}

/** Runs a CloudFormation call through `lstk aws`; the template is read where this server runs. */
async function runCloudFormation(
  args: string[],
  operation: "create-stack" | "delete-stack",
  fallbackMessage: string
) {
  try {
    const missing = await checkLstkAwsDependencies();
    if (missing) return ResponseBuilder.error("Dependency Not Available", missing);

    const result = await runLstkAws(args);
    if (result.exitCode === 0 && result.blocked.length === 0) {
      return ResponseBuilder.markdown(result.stdout.trim() ? result.stdout : fallbackMessage);
    }
    return ResponseBuilder.error(`CloudFormation ${operation} failed`, lstkAwsErrorText(result));
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : String(error);
    return ResponseBuilder.error(
      "CloudFormation Error",
      `An unexpected error occurred: ${errorMessage}`
    );
  }
}

/**
 * Execute the deployment commands based on project type and action
 */
async function executeDeploymentCommands(
  projectType: "cdk" | "terraform" | "sam",
  action: "deploy" | "destroy",
  directory: string,
  variables?: Record<string, string>,
  samOptions?: {
    stackName?: string;
    templatePath?: string;
    /** The template lstk found, used only when neither the call nor samconfig.toml names one */
    detectedTemplatePath?: string;
    s3Bucket?: string;
    resolveS3?: boolean;
    saveParams?: boolean;
  },
  supportNotice = ""
) {
  const absoluteDirectory = path.resolve(directory);
  const baseTitle = `🚀 LocalStack ${projectType.toUpperCase()} ${action === "deploy" ? "Deployment" : "Destruction"}`;
  const events =
    projectType === "terraform"
      ? await executeTerraformCommands(action, absoluteDirectory, variables)
      : projectType === "sam"
        ? await executeSamCommands(action, absoluteDirectory, variables, samOptions)
        : await executeCdkCommands(action, absoluteDirectory, variables);
  const report = formatDeploymentReport(baseTitle, events, supportNotice);
  return ResponseBuilder.markdown(report);
}

/**
 * Execute Terraform commands
 */
async function executeTerraformCommands(
  action: "deploy" | "destroy",
  directory: string,
  variables?: Record<string, string>
): Promise<DeploymentEvent[]> {
  const events: DeploymentEvent[] = [];
  const baseCommand = "lstk";
  const varArgs = variables
    ? Object.entries(variables).flatMap(([k, v]) => ["-var", `${k}=${v}`])
    : [];

  if (action === "deploy") {
    events.push({ type: "header", title: "📦 Initializing Terraform", content: "" });
    const initRes = await runCommand(baseCommand, ["terraform", "init"], {
      cwd: directory,
      env: buildIacCliEnv(),
    });
    events.push({ type: "output", content: stripAnsiCodes(initRes.stdout) });
    if (initRes.stderr) events.push({ type: "warning", content: stripAnsiCodes(initRes.stderr) });
    if (initRes.error) {
      events.push({
        type: "error",
        title: "Error during `lstk terraform init`",
        content: initRes.error.message,
      });
      return events;
    }

    events.push({ type: "header", title: "🔨 Applying Terraform Configuration", content: "" });
    const applyArgs = ["terraform", "apply", "-auto-approve", ...varArgs];
    const applyRes = await runCommand(baseCommand, applyArgs, {
      cwd: directory,
      env: buildIacCliEnv(),
    });
    events.push({ type: "output", content: stripAnsiCodes(applyRes.stdout) });
    if (applyRes.stderr) events.push({ type: "warning", content: stripAnsiCodes(applyRes.stderr) });
    if (applyRes.error) {
      events.push({
        type: "error",
        title: "Error during `lstk terraform apply`",
        content: applyRes.error.message,
      });
      return events;
    }

    const outputRes = await runCommand(baseCommand, ["terraform", "output", "-json"], {
      cwd: directory,
      env: buildIacCliEnv(),
    });
    if (outputRes.stdout.trim()) {
      const parsed = parseTerraformOutputs(outputRes.stdout);
      events.push({ type: "output", content: parsed });
    }
    events.push({ type: "success", content: "Terraform deployment completed successfully!" });
  } else {
    events.push({ type: "header", title: "💥 Destroying Terraform Resources", content: "" });
    const destroyArgs = ["terraform", "destroy", "-auto-approve", ...varArgs];
    const destroyRes = await runCommand(baseCommand, destroyArgs, {
      cwd: directory,
      env: buildIacCliEnv(),
    });
    events.push({ type: "output", content: stripAnsiCodes(destroyRes.stdout) });
    if (destroyRes.stderr)
      events.push({ type: "warning", content: stripAnsiCodes(destroyRes.stderr) });
    if (destroyRes.error) {
      events.push({
        type: "error",
        title: "Error during `lstk terraform destroy`",
        content: destroyRes.error.message,
      });
      return events;
    }
    events.push({
      type: "success",
      content: `Terraform resources in ${directory} have been destroyed.`,
    });
  }
  return events;
}

interface SamConfigDefaults {
  stackName?: string;
  s3Bucket?: string;
  resolveS3?: boolean;
  saveParams?: boolean;
  templatePath?: string;
}

async function loadSamConfigDefaults(directory: string): Promise<SamConfigDefaults> {
  const configPath = path.join(directory, "samconfig.toml");
  try {
    const content = await fs.promises.readFile(configPath, "utf-8");

    const readString = (key: string): string | undefined => {
      const match = content.match(new RegExp(`${key}\\s*=\\s*"([^"]+)"`));
      return match?.[1];
    };
    const readBoolean = (key: string): boolean | undefined => {
      const match = content.match(new RegExp(`${key}\\s*=\\s*(true|false)`));
      return match ? match[1] === "true" : undefined;
    };

    return {
      stackName: readString("stack_name"),
      s3Bucket: readString("s3_bucket"),
      resolveS3: readBoolean("resolve_s3"),
      saveParams: readBoolean("save_params"),
      templatePath: readString("template_file"),
    };
  } catch {
    return {};
  }
}

async function executeSamCommands(
  action: "deploy" | "destroy",
  directory: string,
  variables?: Record<string, string>,
  samOptions?: {
    stackName?: string;
    templatePath?: string;
    /** The template lstk found, used only when neither the call nor samconfig.toml names one */
    detectedTemplatePath?: string;
    s3Bucket?: string;
    resolveS3?: boolean;
    saveParams?: boolean;
  }
): Promise<DeploymentEvent[]> {
  const events: DeploymentEvent[] = [];
  const baseCommand = "lstk";
  const defaults = await loadSamConfigDefaults(directory);
  const inferredStackName = `${path.basename(directory).replace(/[^a-zA-Z0-9-]/g, "-")}-stack`;

  const resolvedStackName = samOptions?.stackName || defaults.stackName || inferredStackName;
  const resolvedRegion = "us-east-1"; // Not configurable at the moment
  // Only `sam build` reads the source template. `sam deploy` takes the one the build wrote to
  // .aws-sam/build/, whose functions carry their installed dependencies.
  const resolvedTemplatePath =
    samOptions?.templatePath || defaults.templatePath || samOptions?.detectedTemplatePath;
  const resolvedS3Bucket = samOptions?.s3Bucket || defaults.s3Bucket;
  const shouldResolveS3 = samOptions?.resolveS3 ?? defaults.resolveS3 ?? !resolvedS3Bucket;
  const shouldSaveParams = samOptions?.saveParams ?? defaults.saveParams ?? false;

  if (action === "deploy") {
    events.push({ type: "header", title: "🏗️ Building SAM Application", content: "" });
    const buildArgs = ["sam", "build", "--cached"];
    if (resolvedTemplatePath) {
      buildArgs.push("--template-file", resolvedTemplatePath);
    }
    events.push({ type: "command", content: `${baseCommand} ${buildArgs.join(" ")}` });
    const buildRes = await runCommand(baseCommand, buildArgs, {
      cwd: directory,
      env: buildIacCliEnv(),
    });
    events.push({ type: "output", content: stripAnsiCodes(buildRes.stdout) });
    if (buildRes.stderr) events.push({ type: "warning", content: stripAnsiCodes(buildRes.stderr) });
    if (buildRes.error) {
      events.push({
        type: "error",
        title: "Error during `lstk sam build`",
        content: buildRes.error.message,
      });
      return events;
    }

    events.push({ type: "header", title: "🚀 Deploying SAM Application", content: "" });
    const deployArgs = [
      "sam",
      "deploy",
      "--no-confirm-changeset",
      "--no-fail-on-empty-changeset",
      "--region",
      resolvedRegion,
      "--stack-name",
      resolvedStackName,
      "--capabilities",
      "CAPABILITY_IAM",
      "CAPABILITY_NAMED_IAM",
    ];
    if (resolvedS3Bucket) {
      deployArgs.push("--s3-bucket", resolvedS3Bucket);
    } else if (shouldResolveS3) {
      deployArgs.push("--resolve-s3");
    }
    if (shouldSaveParams) {
      deployArgs.push("--save-params");
    }
    if (variables && Object.keys(variables).length > 0) {
      deployArgs.push(
        "--parameter-overrides",
        ...Object.entries(variables).map(([k, v]) => `${k}=${v}`)
      );
    }

    events.push({ type: "command", content: `${baseCommand} ${deployArgs.join(" ")}` });
    const deployRes = await runCommand(baseCommand, deployArgs, {
      cwd: directory,
      env: buildIacCliEnv({ CI: "true" }),
    });
    events.push({ type: "output", content: stripAnsiCodes(deployRes.stdout) });
    if (deployRes.stderr)
      events.push({ type: "warning", content: stripAnsiCodes(deployRes.stderr) });
    if (deployRes.error) {
      events.push({
        type: "error",
        title: "Error during `lstk sam deploy`",
        content: deployRes.error.message,
      });
      return events;
    }
    events.push({ type: "success", content: "SAM application deployed successfully!" });
  } else {
    events.push({ type: "header", title: "💥 Deleting SAM Application", content: "" });
    const deleteArgs = [
      "sam",
      "delete",
      "--no-prompts",
      "--region",
      resolvedRegion,
      "--stack-name",
      resolvedStackName,
    ];
    events.push({ type: "command", content: `${baseCommand} ${deleteArgs.join(" ")}` });
    const deleteRes = await runCommand(baseCommand, deleteArgs, {
      cwd: directory,
      env: buildIacCliEnv(),
    });
    events.push({ type: "output", content: stripAnsiCodes(deleteRes.stdout) });
    if (deleteRes.stderr)
      events.push({ type: "warning", content: stripAnsiCodes(deleteRes.stderr) });
    if (deleteRes.error) {
      events.push({
        type: "error",
        title: "Error during `lstk sam delete`",
        content: deleteRes.error.message,
      });
      return events;
    }
    events.push({ type: "success", content: `SAM application in ${directory} has been deleted.` });
  }

  return events;
}

/**
 * Execute CDK commands
 */
async function executeCdkCommands(
  action: "deploy" | "destroy",
  directory: string,
  variables?: Record<string, string>
): Promise<DeploymentEvent[]> {
  const events: DeploymentEvent[] = [];
  const baseCommand = "lstk";
  const contextArgs = variables
    ? Object.entries(variables).flatMap(([key, value]) => ["--context", `${key}=${value}`])
    : [];

  if (action === "deploy") {
    events.push({ type: "header", title: "🥾 Bootstrapping CDK for LocalStack", content: "" });
    const bootstrapRes = await runCommand(baseCommand, ["cdk", "bootstrap"], {
      cwd: directory,
      env: buildIacCliEnv({ CI: "true" }),
    });
    events.push({ type: "output", content: stripAnsiCodes(bootstrapRes.stdout) });
    if (bootstrapRes.stderr)
      events.push({ type: "warning", content: stripAnsiCodes(bootstrapRes.stderr) });
    if (bootstrapRes.error) {
      events.push({
        type: "error",
        title: "Error during `lstk cdk bootstrap`",
        content: bootstrapRes.error.message,
      });
      return events;
    }

    events.push({ type: "header", title: "🚀 Deploying CDK Stack", content: "" });
    const deployRes = await runCommand(
      baseCommand,
      ["cdk", "deploy", "--require-approval", "never", "--all", ...contextArgs],
      { cwd: directory, env: buildIacCliEnv({ CI: "true" }) }
    );
    const cleanDeployOutput = stripAnsiCodes(deployRes.stdout);
    events.push({ type: "output", content: cleanDeployOutput });
    if (deployRes.stderr)
      events.push({ type: "warning", content: stripAnsiCodes(deployRes.stderr) });
    try {
      const parsedOutputs = parseCdkOutputs(cleanDeployOutput);
      if (parsedOutputs && !parsedOutputs.includes("No outputs defined")) {
        events.push({ type: "output", content: parsedOutputs });
      }
    } catch {}
    if (deployRes.error) {
      events.push({
        type: "error",
        title: "Error during `lstk cdk deploy`",
        content: deployRes.error.message,
      });
      return events;
    }
    events.push({ type: "success", content: "CDK stack deployed successfully!" });
  } else {
    events.push({ type: "header", title: "💥 Destroying CDK Stack", content: "" });
    const destroyRes = await runCommand(
      baseCommand,
      ["cdk", "destroy", "--force", "--all", ...contextArgs],
      { cwd: directory, env: buildIacCliEnv({ CI: "true" }) }
    );
    events.push({ type: "output", content: stripAnsiCodes(destroyRes.stdout) });
    if (destroyRes.stderr)
      events.push({ type: "warning", content: stripAnsiCodes(destroyRes.stderr) });
    if (destroyRes.error) {
      events.push({
        type: "error",
        title: "Error during `lstk cdk destroy`",
        content: destroyRes.error.message,
      });
      return events;
    }
    events.push({ type: "success", content: `CDK stack in ${directory} has been destroyed.` });
  }
  return events;
}
