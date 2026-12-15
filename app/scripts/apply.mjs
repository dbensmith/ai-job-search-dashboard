#!/usr/bin/env node
// Plan, then apply that plan, for prd (default) or stg (--env stg).
// Refuses without mise's --confirm-apply (usage_confirm_apply=true) before
// with-settings.mjs is ever invoked, so a refused run triggers no `op`
// prompt at all. A confirmed run is ONE `node deploy/with-settings.mjs node
// deploy/deploy.mjs --plan-and-apply` process: one `op run`, plan then apply.
import { spawnSync } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { DeployError, ENVS } from "../deploy/deploy.mjs";

/** Parse --env (both forms) for apply; defaults to prd. */
export function parseApplyArgs(argv = []) {
  let envName = "prd";
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--env" || arg.startsWith("--env=")) {
      const value = arg === "--env" ? argv[++i] : arg.slice("--env=".length);
      if (!ENVS.includes(value)) throw new DeployError(`Invalid --env ${value === undefined ? "(missing)" : `"${value}"`}: use one of ${ENVS.join(", ")}.`);
      envName = value;
    }
  }
  return { envName, planAndApply: true };
}

/** The command a confirmed apply runs, or null when confirmation is missing. */
export function buildApplyCommand(argv = [], env = process.env) {
  const { envName } = parseApplyArgs(argv);
  if (!env || env.usage_confirm_apply !== "true") return null;
  const args = ["deploy/with-settings.mjs", "node", "deploy/deploy.mjs", "--plan-and-apply"];
  if (envName === "stg") args.push("--env", "stg");
  return { cmd: "node", args, envName };
}

/**
 * Run apply through with-settings.mjs. Returns the exit code: 2 when refused
 * (nothing is executed), otherwise the child process status. exec has the
 * spawnSync shape and is injectable for offline tests.
 */
export function runApply({ argv = [], env = process.env, exec = (cmd, args, opts) => spawnSync(cmd, args, opts), errorLog = console.error } = {}) {
  const { envName } = parseApplyArgs(argv);
  if (!env || env.usage_confirm_apply !== "true") {
    errorLog(`Refusing to change Cloudflare without --confirm-apply. Read-only first: mise run ${envName === "stg" ? "plan-stg" : "plan"}`);
    return 2;
  }
  const command = buildApplyCommand(argv, env);
  const cwd = join(dirname(fileURLToPath(import.meta.url)), "..");
  const result = exec(command.cmd, command.args, { env, cwd, stdio: "inherit" });
  if (typeof result === "number") return result;
  if (result && typeof result.status === "number") return result.status;
  if (result && typeof result.exitCode === "number") return result.exitCode;
  return 0;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    process.exit(runApply({ argv: process.argv.slice(2), env: process.env }));
  } catch (e) {
    console.error(e instanceof DeployError ? `error: ${e.message}` : e);
    process.exit(1);
  }
}
