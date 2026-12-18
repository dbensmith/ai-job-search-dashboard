#!/usr/bin/env node
// Plan-first, idempotent deploy for the dashboard (the records Worker and app/web assets behind Cloudflare Access).
//   OpenTofu  : infra/bootstrap: the R2 bucket that holds OpenTofu state (applied only when the bucket is missing)
//   OpenTofu  : infra: Zero Trust organization (only if the account has none), the D1 database, the R2 files bucket,
//               the Access policies/application/service token, the Worker (bundled from src/ plus app/web as assets)
//               and its custom domain
//   app/web/  : the dashboard page the Worker serves as assets (committed)
//   src/      : the Worker source; `npm run bundle` writes dist/entry.js, which OpenTofu uploads
//
//   node deploy/deploy.mjs --preflight-names   # checks every required secret/variable is set; says which are missing and where
//   node deploy/deploy.mjs --preflight-token   # checks the token works and has each permission; names the missing ones
//   node deploy/deploy.mjs --preflight         # both, in one process (one `op run` when settings come from 1Password)
//   node deploy/deploy.mjs --dry-run       # read-only PLAN (pull requests): creates nothing, not even the state bucket
//   node deploy/deploy.mjs                 # PLAN: ensures the state bucket, then tofu init, validate, plan
//   node deploy/deploy.mjs --apply         # applies exactly the saved plan, runs D1 migrations, smoke-tests
//   node deploy/deploy.mjs --migrate [--env stg|prd]  # idempotently apply migrations/*.sql to that env's D1 database
//   node deploy/deploy.mjs --spikes --env stg        # stg only: verify /api/health, then run the S2/S1/S4 spikes
//
// Environment (never from the repo):
//   CLOUDFLARE_API_TOKEN (secret), CLOUDFLARE_HOSTNAME (a hostname on a zone already in the account),
//   CLOUDFLARE_ACCESS_ALLOWED_EMAILS (comma-separated), TF_ENCRYPTION (state and plan encryption; setup generates it)
// Optional: CLOUDFLARE_ACCOUNT_ID (default: the account that owns the hostname's zone), CLOUDFLARE_ACCESS_TEAM_NAME (default:
// the zone's first label; used only when the account has no Zero Trust team yet)
// The R2 S3 credentials OpenTofu needs for its state are derived from the same API token, so no second secret exists.
import { createHash, randomBytes } from "node:crypto";
import { appendFileSync, existsSync, readFileSync, rmSync, statSync, readdirSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const APP = join(dirname(fileURLToPath(import.meta.url)), "..");
const INFRA = join(APP, "infra");
const BOOTSTRAP = join(INFRA, "bootstrap");
const BOOT_OVERRIDE = join(BOOTSTRAP, "backend_override.tf"); // only during the first bootstrap apply
const BOOT_LOCAL_STATE = join(BOOTSTRAP, "bootstrap.tfstate"); // moved into the bucket right after
const WEB = join(APP, "web"); // the dashboard page the Worker serves as assets
const SRC = join(APP, "src"); // the Worker source the bundle is built from
export const STATE_BUCKET = "ai-job-search-tfstate";
export const ENVS = ["stg", "prd"];
const ORG_ADDR = "cloudflare_zero_trust_organization.org";

export class DeployError extends Error {}

/** The saved plan file for an environment. */
export function planPath(envName) {
  return join(INFRA, envName === "stg" ? "dashboard-stg.tfplan" : "dashboard.tfplan");
}

/** Extra `tofu init` backend settings for an environment: stg uses its own state key. */
export function backendConfigArgs(envName) {
  return envName === "stg" ? ["-backend-config=key=ai-job-search/stg.tfstate"] : [];
}

/** The stg hostname derived from the prd hostname: `<first-label>-stg.<rest>`, one label deep. */
export function stgHostname(host) {
  const h = String(host || "").trim().toLowerCase();
  if (!h) return h;
  const dot = h.indexOf(".");
  return dot === -1 ? `${h}-stg` : `${h.slice(0, dot)}-stg${h.slice(dot)}`;
}

/** The effective hostname for an environment: the explicit stg override when set, else the derived one. */
export function hostFor(env, envName = "prd") {
  if (envName === "stg") return (env.CLOUDFLARE_HOSTNAME_STG || stgHostname(env.CLOUDFLARE_HOSTNAME || "")).toLowerCase();
  return (env.CLOUDFLARE_HOSTNAME || "").toLowerCase();
}

/** The 1Password records-consumer item for an environment (always environment-suffixed). */
export function recordsItemFor(envName = "prd") {
  return `ai-job-search-records-${envName}`;
}

/** The 1Password app vault for an environment: a per-env override, else OP_VAULT_APP, else a generic default. */
export function recordsVaultFor(env, envName = "prd") {
  if (envName === "stg" && env?.OP_VAULT_APP_STG) return env.OP_VAULT_APP_STG;
  return env?.OP_VAULT_APP || (envName === "stg" ? "ai-job-search-stg" : "ai-job-search");
}

function resolveEnvName(envNameOrOpts, fallback = "prd") {
  if (typeof envNameOrOpts === "string" && envNameOrOpts) return envNameOrOpts;
  if (envNameOrOpts && typeof envNameOrOpts === "object" && envNameOrOpts.envName) return envNameOrOpts.envName;
  return fallback;
}

/** Parse the CLI flags shared by the entry point and the tests. */
export function parseArgs(argv) {
  const args = { apply: false, dryRun: false, recordsCredentials: false, planAndApply: false, migrate: false, spikes: false, envName: "prd" };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--apply") args.apply = true;
    else if (arg === "--dry-run") args.dryRun = true;
    else if (arg === "--plan-and-apply") args.planAndApply = true;
    else if (arg === "--migrate") args.migrate = true;
    else if (arg === "--spikes") args.spikes = true;
    else if (arg === "--records-credentials") args.recordsCredentials = true;
    else if (arg === "--env" || arg.startsWith("--env=")) {
      const value = arg === "--env" ? argv[++i] : arg.slice("--env=".length);
      if (!ENVS.includes(value)) throw new DeployError(`Invalid --env ${value === undefined ? "(missing)" : `"${value}"`}: use one of ${ENVS.join(", ")}.`);
      args.envName = value;
    }
  }
  return args;
}

/** Where the deploy settings come from: OP_VAULT_BOOTSTRAP set means 1Password (`op run --env-file 1password.env`, see
 * deploy/with-settings.mjs), unset means plain environment variables (GitHub secrets in CI). */
export function secretsMode(env) {
  return env.OP_VAULT_BOOTSTRAP ? "onepassword" : "env";
}
// One entry per setting the deploy needs, and how GitHub stores it in env mode.
const SETTINGS = [
  { name: "CLOUDFLARE_API_TOKEN", kind: "secret" },
  { name: "CLOUDFLARE_HOSTNAME", kind: "secret" },
  { name: "CLOUDFLARE_ACCESS_ALLOWED_EMAILS", kind: "secret" },
];
export const VALUE_RULES = {
  CLOUDFLARE_HOSTNAME: [(v) => /^[a-z0-9]([a-z0-9.-]*[a-z0-9])?\.[a-z]{2,}$/.test(v.toLowerCase()), "Must be a hostname such as dashboard.example.com (no https://, no path)."],
  CLOUDFLARE_HOSTNAME_STG: [(v) => /^[a-z0-9]([a-z0-9.-]*[a-z0-9])?\.[a-z]{2,}$/.test(v.toLowerCase()), "Must be a hostname such as dashboard-stg.example.com (no https://, no path)."],
  CLOUDFLARE_ACCESS_ALLOWED_EMAILS: [(v) => { const e = v.split(",").map((s) => s.trim()).filter(Boolean); return e.length > 0 && e.every((x) => /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(x)); }, "Must be comma-separated email addresses."],
};
const HELP = {
  CLOUDFLARE_API_TOKEN: "Create the token (app/DEPLOY.md step 1) and save it.",
  CLOUDFLARE_HOSTNAME: "A hostname on a zone in your Cloudflare account, for example dashboard.example.com.",
  CLOUDFLARE_HOSTNAME_STG: "Optional hostname for the stg environment, for example dashboard-stg.example.com. Unset derives it from CLOUDFLARE_HOSTNAME.",
  CLOUDFLARE_ACCESS_ALLOWED_EMAILS: "The email address(es) allowed to sign in, comma-separated.",
};

/**
 * Every problem with the deploy settings, as {name, kind, fix} (kind: secret | variable | environment), so CI can list them all at once.
 * env mode: the values come from the environment (GitHub secrets in CI). 1password mode: the values were injected by `op run`
 * from app/1password.env (vault OP_VAULT_BOOTSTRAP), so a missing one is fixed in the 1Password item.
 */
/** Which 1Password item (in the bootstrap vault) holds each deploy setting; app/1password.env references the same items. */
export const OP_ITEMS = {
  CLOUDFLARE_API_TOKEN: "ai-job-search-cloudflare-deploy-token",
  CLOUDFLARE_HOSTNAME: "ai-job-search-deploy-settings",
  CLOUDFLARE_ACCESS_ALLOWED_EMAILS: "ai-job-search-deploy-settings",
  TF_ENCRYPTION: "ai-job-search-tf-encryption",
  CLOUDFLARE_D1_EXPORT_TOKEN_PRD: "ai-job-search-cloudflare-d1-export-token-prd",
  CLOUDFLARE_D1_EXPORT_TOKEN_STG: "ai-job-search-cloudflare-d1-export-token-stg",
};

export function envProblems(env, envNameOrOpts) {
  const envName = resolveEnvName(envNameOrOpts);
  const problems = [];
  const miss = (name, kind, fix) => problems.push({ name, kind, fix });
  const op = secretsMode(env) === "onepassword";
  for (const { name, kind } of SETTINGS) {
    const value = env[name];
    const k = op ? "environment" : kind;
    const pre = op ? `Set this in the 1Password item ${OP_ITEMS[name]} (vault ${env.OP_VAULT_BOOTSTRAP}); \`mise run setup --source 1password\` creates it. ` : "";
    if (!value) miss(name, k, `${pre}${HELP[name]}`);
    else if (VALUE_RULES[name] && !VALUE_RULES[name][0](value)) miss(name, k, `${pre}${VALUE_RULES[name][1]}`);
  }
  if (env.CLOUDFLARE_HOSTNAME_STG && !VALUE_RULES.CLOUDFLARE_HOSTNAME_STG[0](env.CLOUDFLARE_HOSTNAME_STG)) {
    miss("CLOUDFLARE_HOSTNAME_STG", op ? "environment" : "variable", HELP.CLOUDFLARE_HOSTNAME_STG);
  }
  const teamName = (env.CLOUDFLARE_ACCESS_TEAM_NAME || "").toLowerCase();
  if (teamName && !/^[a-z0-9]([a-z0-9-]{0,30}[a-z0-9])?$/.test(teamName)) miss("CLOUDFLARE_ACCESS_TEAM_NAME", "variable", "Optional; must be a short lowercase name (letters, digits, hyphens), or delete it.");
  void envName;
  return problems;
}

export function checkEnv(env, envNameOrOpts) {
  const envName = resolveEnvName(envNameOrOpts);
  const problems = envProblems({ ...env, OP_VAULT_BOOTSTRAP: "" }, envName);
  if (problems.length) {
    const absent = problems.filter((p) => !env[p.name]).map((p) => p.name);
    throw new DeployError(absent.length ? `Missing environment variables: ${absent.join(", ")}` : problems.map((p) => `${p.name}: ${p.fix}`).join(" "));
  }
  const emails = env.CLOUDFLARE_ACCESS_ALLOWED_EMAILS.split(",").map((s) => s.trim()).filter(Boolean);
  const host = hostFor(env, envName);
  const prdHost = (env.CLOUDFLARE_HOSTNAME || "").toLowerCase();
  const stgHost = envName === "stg" ? host : (env.CLOUDFLARE_HOSTNAME_STG ? env.CLOUDFLARE_HOSTNAME_STG.toLowerCase() : stgHostname(prdHost));
  const hostnames = [...new Set([prdHost, stgHost].filter(Boolean))];
  return { account: env.CLOUDFLARE_ACCOUNT_ID || "", host, hostname: host, hostnames, hostnameStg: stgHost, hostStg: stgHost, emails, teamName: (env.CLOUDFLARE_ACCESS_TEAM_NAME || "").toLowerCase(),
    zoneName: "", zoneId: "", teamDomain: "", vaultBootstrap: env.OP_VAULT_BOOTSTRAP || "", vaultApp: env.OP_VAULT_APP || "" };
}

// Reports go to the job summary and, for pull requests, a comment file the workflow posts. Nothing personal is written:
// the hostname and email addresses are replaced before anything leaves this process.
function makeReport(env, writeFile = writeFileSync) {
  return (md, { comment = true } = {}) => {
    if (env.GITHUB_STEP_SUMMARY) appendFileSync(env.GITHUB_STEP_SUMMARY, `${md}\n`);
    if (comment && env.COMMENT_FILE) writeFile(env.COMMENT_FILE, `<!-- dashboard-deploy-report -->\n${md}\n`);
  };
}
export function redact(text, c) {
  let out = String(text ?? "");
  const values = [
    c?.host, c?.hostname, c?.hostStg, c?.hostnameStg, ...(c?.hostnames || []), ...(c?.emails || []),
    c?.zoneName, c?.zoneId, c?.account, c?.accountId, c?.teamName, c?.teamDomain,
    c?.vaultBootstrap, c?.vaultApp,
    ...(c?.extraSecrets || []), c?.extraSecret, c?.clientId, c?.clientSecret,
    c?.teamName ? `${c.teamName}.cloudflareaccess.com` : "",
  ].filter((v) => typeof v === "string" && v);
  for (const v of [...new Set(values)].sort((a, b) => b.length - a.length)) out = out.split(v).join("***");
  return out;
}

/** Secret values worth redacting from logs and errors. Only values of length >= 6 are included so a short test token
 * cannot mangle substrings through redact(). */
export function secretExtras(env = {}) {
  return [
    env?.CLOUDFLARE_API_TOKEN,
    env?.CLOUDFLARE_D1_EXPORT_TOKEN_PRD,
    env?.CLOUDFLARE_D1_EXPORT_TOKEN_STG,
    env?.TF_ENCRYPTION,
  ].filter((v) => typeof v === "string" && v.length >= 6);
}

const settingsUrl = (env, kind) => `https://github.com/${env.GITHUB_REPOSITORY || "<owner>/<repo>"}/settings/${kind === "secret" ? "secrets" : "variables"}/actions/new`;

/** Step 1 of CI: which settings are missing or malformed, and exactly where to set them. Throws if any. */
export function preflightNames(env, report = makeReport(env), envNameOrOpts) {
  let envName = resolveEnvName(envNameOrOpts);
  if (report && typeof report !== "function") { envName = resolveEnvName(report, envName); report = report.report || makeReport(env); }
  const problems = envProblems(env, envName);
  if (env.PF_CONFIG_ERROR) problems.unshift({ name: "OP_VAULT_BOOTSTRAP", kind: "conflict", fix: env.PF_CONFIG_ERROR });
  const op = secretsMode(env) === "onepassword" && !env.PF_CONFIG_ERROR;
  // Never embed the vault name itself in the summary/comment: name the variable, not its value.
  const mode = op ? "1Password (OP_VAULT_BOOTSTRAP, read by op run from app/1password.env)" : "environment variables, GitHub secrets in CI (OP_VAULT_BOOTSTRAP not set)";
  const c = { host: (env.CLOUDFLARE_HOSTNAME || "").toLowerCase(), hostname: (env.CLOUDFLARE_HOSTNAME || "").toLowerCase(),
    hostStg: (env.CLOUDFLARE_HOSTNAME_STG || "").toLowerCase(), hostnameStg: (env.CLOUDFLARE_HOSTNAME_STG || "").toLowerCase(),
    hostnames: [(env.CLOUDFLARE_HOSTNAME || "").toLowerCase(), (env.CLOUDFLARE_HOSTNAME_STG || "").toLowerCase()].filter(Boolean),
    emails: (env.CLOUDFLARE_ACCESS_ALLOWED_EMAILS || "").split(",").map((s) => s.trim()).filter(Boolean),
    account: env.CLOUDFLARE_ACCOUNT_ID || "", teamName: (env.CLOUDFLARE_ACCESS_TEAM_NAME || "").toLowerCase(),
    vaultBootstrap: env.OP_VAULT_BOOTSTRAP || "", vaultApp: env.OP_VAULT_APP || "" };
  const rows = SETTINGS.map(({ name, kind }) => `| \`${name}\` | ${op ? "1Password item" : kind} | ${problems.some((p) => p.name === name) ? "❌ missing or invalid" : "✅ set"} |`);
  if (env.CLOUDFLARE_HOSTNAME_STG) rows.push(`| \`CLOUDFLARE_HOSTNAME_STG\` | ${op ? "1Password item" : "variable"} | ${problems.some((p) => p.name === "CLOUDFLARE_HOSTNAME_STG") ? "❌ missing or invalid" : "✅ set"} |`);
  const head = `Settings source: **${mode}**.\n\n`;
  if (!problems.length) {
    report(redact(`### Preflight: settings\n\n${head}| Name | Where | Status |\n| --- | --- | --- |\n${rows.join("\n")}`, c), { comment: false });
    return;
  }
  const where = (p) => (["environment", "conflict"].includes(p.kind) ? "" : ` [Set it here](${settingsUrl(env, p.kind)}).`);
  const fixes = problems.map((p) => redact(`- **\`${p.name}\`** (${p.kind}): ${p.fix}${where(p)}`, c));
  const md = `### ❌ Dashboard deploy is not configured\n\nThis run stopped before touching Cloudflare. ${head}Fix these, then re-run the workflow:\n\n${fixes.join("\n")}\n\n| Name | Where | Status |\n| --- | --- | --- |\n${rows.join("\n")}\n\nFull steps: app/DEPLOY.md.`;
  report(redact(md, c));
  for (const p of problems) console.log(redact(`::error title=${p.kind === "conflict" ? "Two settings sources" : `Missing ${p.kind}`} ${p.name}::${p.fix}${["environment", "conflict"].includes(p.kind) ? "" : ` Set it at ${settingsUrl(env, p.kind)}`}`, c));
  throw new DeployError(`Not configured: ${problems.map((p) => p.name).join(", ")}`);
}

const PROBES = [
  ["Workers Scripts: Edit (account)", (a) => `/accounts/${a}/workers/scripts`],
  ["Workers R2 Storage: Edit (account). R2 may also need enabling: Dashboard, R2 Object Storage, free plan", (a) => `/accounts/${a}/r2/buckets`],
  ["D1: Edit (account)", (a) => `/accounts/${a}/d1/database?per_page=1`],
  ["Access: Apps and Policies: Edit (account). Zero Trust may also need enabling: Dashboard, Zero Trust, Free plan", (a) => `/accounts/${a}/access/apps?per_page=1`],
  ["Access: Service Tokens: Edit (account)", (a) => `/accounts/${a}/access/service_tokens?per_page=1`],
  ["Workers Scripts: Edit (account; it also grants the Workflows API)", (a) => `/accounts/${a}/workflows?per_page=1`],
  ["Workers Routes: Edit (zone)", (a, z) => `/zones/${z}/workers/routes`],
  ["DNS: Edit (zone)", (a, z) => `/zones/${z}/dns_records?per_page=1`],
];

/** Step 2 of CI: the token is live, sees the zone, and can reach every API the deploy uses. Read-only probes. */
export async function preflightToken(env, { fetchFn = fetch, report = makeReport(env), envName = "prd" } = {}) {
  const api = makeApi(env, fetchFn);
  const host = hostFor(env, envName);
  const prdHost = (env.CLOUDFLARE_HOSTNAME || "").toLowerCase();
  const stgHost = envName === "stg" ? host : (env.CLOUDFLARE_HOSTNAME_STG ? env.CLOUDFLARE_HOSTNAME_STG.toLowerCase() : stgHostname(prdHost));
  const c = { host, hostname: host, hostStg: stgHost, hostnameStg: stgHost, hostnames: [...new Set([prdHost, stgHost].filter(Boolean))],
    emails: (env.CLOUDFLARE_ACCESS_ALLOWED_EMAILS || "").split(",").map((s) => s.trim()).filter(Boolean),
    zoneName: "", zoneId: "", account: env.CLOUDFLARE_ACCOUNT_ID || "",
    teamName: (env.CLOUDFLARE_ACCESS_TEAM_NAME || "").toLowerCase(), teamDomain: "",
    vaultBootstrap: env.OP_VAULT_BOOTSTRAP || "", vaultApp: env.OP_VAULT_APP || "",
    extraSecrets: secretExtras(env) };
  const problems = []; const warnings = []; const oks = [];
  const fail = (m) => problems.push(m);
  let zone = null;
  try { zone = await findZone(api, c.host); oks.push(`Zone found for the hostname (token has Zone: Read)`); } catch (e) { fail(`${e.message}`); }
  if (zone) {
    c.zoneName = zone.name || ""; c.zoneId = zone.id || ""; c.accountId = zone.account || ""; c.account = c.account || zone.account || "";
    if (!c.teamName && zone.name) c.teamName = zone.name.split(".")[0].replace(/[^a-z0-9-]/g, "").slice(0, 32);
  }
  let verified = false;
  try { verified = (await api("/user/tokens/verify")).status === "active"; } catch { /* account-owned tokens verify under the account */ }
  const account = env.CLOUDFLARE_ACCOUNT_ID || zone?.account || "";
  if (!verified && account) { try { verified = (await api(`/accounts/${account}/tokens/verify`)).status === "active"; } catch { /* handled below */ } }
  if (!verified && !problems.length) fail("The Cloudflare API rejected CLOUDFLARE_API_TOKEN (invalid, expired or revoked). Create a new one (app/DEPLOY.md step 1).");
  if (zone && env.CLOUDFLARE_ACCOUNT_ID && zone.account && env.CLOUDFLARE_ACCOUNT_ID !== zone.account) fail(`CLOUDFLARE_ACCOUNT_ID does not own the zone ${zone.name}. Delete that variable to use the zone's account.`);
  if (zone && account && !problems.length) {
    for (const [what, path] of PROBES) {
      try { await api(path(account, zone.id)); oks.push(what.split(".")[0]); } catch (e) { fail(`Token cannot use ${what}. Cloudflare said: ${e.message}`); }
    }
    try { const orgRes = await api(`/accounts/${account}/access/organizations`); c.teamDomain = orgRes?.auth_domain || c.teamDomain; oks.push("Zero Trust team exists (it will be reused)"); } catch (e) {
      if (e.status === 404) oks.push("No Zero Trust team yet (OpenTofu will create one)");
      else fail(`Token cannot read the Zero Trust organization (needs Access: Organizations, Identity Providers, and Groups: Edit; Zero Trust may also need enabling). Cloudflare said: ${e.message}`);
    }
    try {
      const attached = await api(`/accounts/${account}/workers/domains?hostname=${encodeURIComponent(c.host)}`);
      if (attached?.length) oks.push(`Hostname already attached to Worker "${attached[0].service}" (will be updated in place)`);
      else if ((await api(`/zones/${zone.id}/dns_records?name=${encodeURIComponent(c.host)}`))?.length) warnings.push(`A DNS record already exists for the hostname and no Worker owns it. Attaching the Worker will fail until you delete that record in the Cloudflare DNS page, or choose another hostname.`);
    } catch { /* already reported by the probes above */ }
  }
  for (let i = 0; i < problems.length; i++) problems[i] = redact(String(problems[i]), c);
  for (let i = 0; i < warnings.length; i++) warnings[i] = redact(String(warnings[i]), c);
  for (let i = 0; i < oks.length; i++) oks[i] = redact(String(oks[i]), c);
  const lines = [...problems.map((m) => `- ❌ ${m}`), ...warnings.map((m) => `- ⚠️ ${m}`), ...oks.map((m) => `- ✅ ${m}`)];
  if (problems.length) {
    report(redact(`### ❌ Cloudflare token check failed\n\nThis run stopped before changing anything. Edit the token at https://dash.cloudflare.com/profile/api-tokens (add the permissions listed, keep the same secret value), then re-run.\n\n${lines.join("\n")}`, c));
    for (const m of problems) console.log(redact(`::error title=Cloudflare token::${m.replace(/\n/g, " ")}`, c));
    throw new DeployError(redact(`Token check failed (${problems.length} problem${problems.length > 1 ? "s" : ""})`, c));
  }
  report(redact(`### Preflight: Cloudflare token\n\n${lines.join("\n")}`, c), { comment: false });
  return { warnings };
}

/** Both preflight steps in one process, so `mise run preflight` resolves the 1Password settings once (`op run` runs in
 * with-settings.mjs around this process) instead of once per step. The names step still fails first, before any
 * Cloudflare call, exactly as the separate CI steps do. */
export async function preflight(env, { fetchFn = fetch, report = makeReport(env), envName = "prd" } = {}) {
  preflightNames(env, report, envName);
  return preflightToken(env, { fetchFn, report, envName });
}

export function makeApi(env, fetchFn = fetch) {
  return async (path, opts = {}) => {
    const method = opts.method || "GET";
    const init = { headers: { Authorization: `Bearer ${env.CLOUDFLARE_API_TOKEN}` } };
    if (opts.method) init.method = opts.method;
    if (opts.body !== undefined) {
      init.headers["Content-Type"] = "application/json";
      init.body = JSON.stringify(opts.body);
    }
    const res = await fetchFn(`https://api.cloudflare.com/client/v4${path}`, init);
    let json = {};
    try { json = await res.json(); } catch { /* non-JSON body */ }
    if (!res.ok || json.success === false) {
      const msg = (json.errors || []).map((e) => e.message).join("; ") || `HTTP ${res.status}`;
      const err = new DeployError(`Cloudflare API ${method} ${path} failed: ${msg}`);
      err.status = res.status;
      throw err;
    }
    return json.result;
  };
}

/** The zone that serves the hostname: the longest suffix of it that is a zone the token can see. */
export async function findZone(api, host) {
  const labels = host.split(".");
  for (let i = 0; i < labels.length - 1; i++) {
    const name = labels.slice(i).join(".");
    const [zone] = await api(`/zones?name=${encodeURIComponent(name)}`);
    if (zone) return { id: zone.id || "", name: zone.name, account: zone.account?.id || "" };
  }
  throw new DeployError(`No Cloudflare zone found for ${host}. Its domain must already be in the Cloudflare account, and the API token needs Zone: Read on it.`);
}

const VAULT_DUP_RE = /More than one vault matches/;
const VAULT_AUTH_RE = /RequestDelegatedSession|not signed in|locked|account is not signed in|authorization/i;
const VAULT_NOT_FOUND_RE = /isn't a vault|vault not found|could not find vault|does not have a vault/i;

function execResultText(result) {
  if (result == null) return "";
  if (typeof result === "string") return result;
  if (Array.isArray(result)) return "";
  if (typeof result === "object") return [result.stderr, result.stdout, result.output, result.message].filter(Boolean).join("\n");
  return String(result);
}
function execResultStatus(result) {
  if (result && typeof result === "object" && !Array.isArray(result)) {
    if (typeof result.status === "number") return result.status;
    if (typeof result.exitCode === "number") return result.exitCode;
  }
  return undefined;
}

/** Normalize an exec result to {stdout, stderr, status}; accepts a plain string (the classic mock), null, or a result object. */
export function normalizeExecResult(result) {
  if (result == null) return { stdout: "", stderr: "", status: 0 };
  if (typeof result === "string") return { stdout: result, stderr: "", status: 0 };
  if (Array.isArray(result)) return { stdout: JSON.stringify(result), stderr: "", status: 0 };
  if (typeof result === "object") {
    const stdout = typeof result.stdout === "string" ? result.stdout : typeof result.output === "string" ? result.output : "";
    const stderr = typeof result.stderr === "string" ? result.stderr : "";
    const status = execResultStatus(result) ?? 0;
    return { stdout, stderr, status };
  }
  return { stdout: String(result), stderr: "", status: 0 };
}

/** Run a command captured (never inherited) and redact any failure through `c` before throwing. Returns the normalized result. */
export function execCaptured(execFn, cmd, args, opts = {}, c = null) {
  let result;
  try {
    result = execFn(cmd, args, { ...opts, capture: true, captureStderr: true, captureResult: true });
  } catch (e) {
    const stdout = typeof e?.stdout === "string" ? e.stdout : "";
    const stderr = typeof e?.stderr === "string" ? e.stderr : "";
    const err = new DeployError(redact(String(e?.message || `${cmd} failed`), c));
    err.stdout = redact(stdout, c);
    err.stderr = redact(stderr, c);
    if (typeof e?.status === "number") err.status = e.status;
    else if (typeof e?.exitCode === "number") err.status = e.exitCode;
    throw err;
  }
  const norm = normalizeExecResult(result);
  if (norm.status !== 0) {
    const base = `${cmd} ${args.filter((a) => !a.startsWith("-chdir")).slice(0, 3).join(" ")} failed`;
    const detail = [norm.stderr, norm.stdout].filter(Boolean).join("\n").trim();
    const err = new DeployError(redact(detail ? `${base}: ${detail}` : base, c));
    err.stdout = redact(norm.stdout, c);
    err.stderr = redact(norm.stderr, c);
    err.status = norm.status;
    throw err;
  }
  return norm;
}

/** Captured run whose output is logged only after redaction. Returns stdout (raw, for callers that parse it). */
export function execLogged(execFn, logFn, cmd, args, opts = {}, c = null) {
  const r = execCaptured(execFn, cmd, args, opts, c);
  for (const chunk of [r.stdout, r.stderr]) {
    if (chunk && chunk.trim()) logFn(redact(chunk, c).replace(/\s+$/, ""));
  }
  return r.stdout;
}

/** Captured run returning raw stdout; the caller redacts before logging or reporting it. */
export function execText(execFn, cmd, args, opts = {}, c = null) {
  return execCaptured(execFn, cmd, args, opts, c).stdout;
}

/**
 * One upfront snapshot of a 1Password vault via `op item list --vault <vault> --format json`.
 * Exit 0 means the vault exists and is unique (never creates another). Duplicate-vault and
 * auth/session errors fail fast with their stderr; only a genuine vault-not-found creates the
 * vault (once, when createIfMissing). Accepts getVaultSnapshot(vault, {exec, createIfMissing})
 * or getVaultSnapshot({vault, exec, createIfMissing}); exec has the defaultExec shape.
 */
export function getVaultSnapshot(vaultOrOpts, optsArg = {}) {
  let vault; let opts;
  if (typeof vaultOrOpts === "string") { vault = vaultOrOpts; opts = typeof optsArg === "function" ? { exec: optsArg } : (optsArg || {}); }
  else { opts = vaultOrOpts || {}; vault = opts.vault || opts.name || opts.vaultName; }
  if (!vault) throw new DeployError("getVaultSnapshot needs a vault name.");
  const exec = opts.exec || defaultExec;
  const createIfMissing = opts.createIfMissing ?? opts.create ?? true;
  const classify = (text, cause) => {
    const fail = (msg) => {
      const err = new DeployError(msg || "op item list failed");
      if (cause?.stderr) err.stderr = cause.stderr;
      if (cause?.status) err.status = cause.status;
      throw err;
    };
    if (VAULT_DUP_RE.test(text) || VAULT_AUTH_RE.test(text)) fail(text.trim() || cause?.message);
    if (VAULT_NOT_FOUND_RE.test(text)) {
      if (!createIfMissing) return [];
      const created = exec("op", ["vault", "create", vault], { capture: true, captureStderr: true });
      const st = execResultStatus(created);
      if (st !== undefined && st !== 0) throw new DeployError(execResultText(created) || `op vault create ${vault} failed`);
      return [];
    }
    fail(text.trim() || cause?.message);
  };
  let result;
  try {
    result = exec("op", ["item", "list", "--vault", vault, "--format", "json"], { capture: true, captureStderr: true });
  } catch (e) {
    const text = [e?.stderr, e?.stdout, e?.message].filter(Boolean).join("\n");
    return classify(text, e);
  }
  const status = execResultStatus(result);
  if (status !== undefined && status !== 0) {
    const text = execResultText(result);
    return classify(text, new DeployError(text || `op item list --vault ${vault} failed`));
  }
  if (Array.isArray(result)) return result;
  const text = execResultText(result).trim();
  if (!text) return [];
  try { const parsed = JSON.parse(text); return Array.isArray(parsed) ? parsed : parsed ? [parsed] : []; } catch { return []; }
}

/** R2's S3 credentials for an API token: access key id = the token's id, secret = SHA-256 hex of the token value. */
export async function r2Credentials(api, env, account) {
  let id;
  try { id = (await api("/user/tokens/verify")).id; } catch { id = (await api(`/accounts/${account}/tokens/verify`)).id; }
  return { AWS_ACCESS_KEY_ID: id, AWS_SECRET_ACCESS_KEY: createHash("sha256").update(env.CLOUDFLARE_API_TOKEN).digest("hex") };
}

/** Pure: the Workers runtime date from wrangler.toml, so local dev (wrangler dev) and the deployed Worker match. */
export function compatibilityDate(template) {
  const m = template.match(/^compatibility_date\s*=\s*"(\d{4}-\d{2}-\d{2})"/m);
  if (!m) throw new DeployError("wrangler.toml has no compatibility_date");
  return m[1];
}

/** Addresses a saved plan would delete or replace. */
export function planDestroys(planJson) {
  try { return (JSON.parse(planJson).resource_changes || []).filter((r) => r.change?.actions?.includes("delete")).map((r) => r.address); } catch { return ["(unreadable plan)"]; }
}

/** Newest modification time under a directory (recursive), or 0 when it does not exist. */
function newest(dir, keep = () => true) {
  if (!existsSync(dir)) return 0;
  return Math.max(0, ...readdirSync(dir, { withFileTypes: true }).map((e) => {
    const p = join(dir, e.name);
    return e.isDirectory() ? newest(p, keep) : keep(e.name) ? statSync(p).mtimeMs : 0;
  }));
}
const webReady = () => existsSync(join(WEB, "index.html"));

/** Default delay between transient smoke-test retries. */
export const defaultSleep = (ms) => new Promise((r) => setTimeout(r, ms));

const TRANSIENT_STATUSES = new Set([525, 526, 530]);

/**
 * Fetch, retrying only transient TLS / custom-domain propagation failures:
 * a thrown network/TLS error, or a Cloudflare edge status 525/526/530. Any
 * other response (including an unblocked 200) is returned immediately, so
 * callers can fail fast on it. `retries` (alias smokeRetries) is the number
 * of retries after the first attempt; `delayMs` (alias smokeDelayMs) is the
 * wait between attempts, via the injectable `sleep`.
 */
export async function fetchWithTransientRetry(fetchFn = fetch, url, init = {}, { retries = 6, smokeRetries, delayMs = 10000, smokeDelayMs, sleep = defaultSleep, log } = {}) {
  const maxRetries = smokeRetries ?? retries ?? 6;
  const waitMs = smokeDelayMs ?? delayMs ?? 10000;
  let attempt = 0;
  for (;;) {
    try {
      const res = await fetchFn(url, init);
      if (!res || !TRANSIENT_STATUSES.has(res.status) || attempt >= maxRetries) return res;
    } catch (e) {
      if (attempt >= maxRetries) throw e;
    }
    attempt += 1;
    if (log) log(`Transient TLS/custom-domain error; retrying (${attempt}/${maxRetries})...`);
    await sleep(waitMs);
  }
}
export const retryTransientFetch = fetchWithTransientRetry;
export const withTransientRetry = fetchWithTransientRetry;

/** The migrations ledger: one row per migration file already applied to a database. */
export const MIGRATIONS_LEDGER = "schema_migrations";

/** Flatten `wrangler d1 execute --json` output into its result rows ([] when unparseable). */
export function parseD1Rows(text) {
  const raw = String(text ?? "");
  const start = raw.indexOf("[");
  const end = raw.lastIndexOf("]");
  if (start === -1 || end <= start) return [];
  try {
    const parsed = JSON.parse(raw.slice(start, end + 1));
    if (!Array.isArray(parsed)) return [];
    return parsed.flatMap((entry) => (entry && Array.isArray(entry.results) ? entry.results : []));
  } catch {
    return [];
  }
}

/**
 * Apply the pending `*.sql` files in `migrationsDir` (sorted lexicographically)
 * to the remote D1 database for `envName`, tracking them in the
 * `schema_migrations` ledger so each file runs once per database. 0001 re-runs
 * every time on purpose: it is all IF NOT EXISTS, and that is what bootstraps
 * databases created before the ledger existed. `0001_initial.sql` is frozen:
 * never add a column reference to it, since an existing database does not have
 * the column yet when it re-runs. A database with no migrations is a no-op.
 * Reuses `context` when called from `run()` so the zone/account are not looked
 * up twice; otherwise resolves them via checkEnv + findZone. All wrangler
 * output is captured and logged only after redaction through the context, so
 * no hostname, account id or email can leak.
 */
export async function migrateD1({ env, envName = "prd", exec = defaultExec, fetchFn = fetch, log = console.log, migrationsDir = join(APP, "migrations"), listDir = readdirSync, context, now = () => new Date().toISOString() } = {}) {
  const effectiveEnv = env || process.env;
  let c = context;
  if (!c) {
    c = checkEnv(effectiveEnv, envName);
    c.vaultBootstrap = effectiveEnv.OP_VAULT_BOOTSTRAP || c.vaultBootstrap || "";
    c.vaultApp = effectiveEnv.OP_VAULT_APP || c.vaultApp || "";
    const api = makeApi(effectiveEnv, fetchFn);
    let zone;
    try { zone = await findZone(api, c.host); } catch (e) { const err = new DeployError(redact(String(e?.message || e), c)); if (typeof e?.status === "number") err.status = e.status; throw err; }
    c.zoneName = zone.name || ""; c.zoneId = zone.id || ""; c.accountId = zone.account || "";
    if (c.account && zone.account && c.account !== zone.account) throw new DeployError(redact(`CLOUDFLARE_ACCOUNT_ID does not own the zone ${zone.name}. Remove the variable to use the zone's account.`, c));
    c.account = c.account || zone.account;
    if (!c.account) throw new DeployError(redact("Could not read the account id from the zone. Set CLOUDFLARE_ACCOUNT_ID.", c));
  } else {
    if (!c.account && c.accountId) c.account = c.accountId;
    if (!c.account) throw new DeployError("migrateD1 context has no Cloudflare account id.");
  }
  let entries;
  try {
    entries = listDir(migrationsDir);
  } catch {
    log(redact(`ok: no D1 migrations to apply for ${envName} (migrations directory missing)`, c));
    return { envName, files: [], applied: [] };
  }
  const files = (Array.isArray(entries) ? entries : [])
    .map((e) => (typeof e === "string" ? e : e?.name))
    .filter((name) => typeof name === "string" && name.endsWith(".sql"))
    .sort();
  if (!files.length) {
    log(redact(`ok: no D1 migrations to apply for ${envName}`, c));
    return { envName, files: [], applied: [] };
  }
  const dbName = `job-search-data-${envName}`;
  const wranglerOpts = { cwd: APP, env: { ...effectiveEnv, CLOUDFLARE_ACCOUNT_ID: c.account, WRANGLER_SEND_METRICS: "false" }, capture: true, captureStderr: true };
  const sql = (statement) =>
    execText(exec, "npx", ["wrangler", "d1", "execute", dbName, "--remote", "--yes", "--command", statement], wranglerOpts, c);
  const sqlJson = (statement) =>
    parseD1Rows(execText(exec, "npx", ["wrangler", "d1", "execute", dbName, "--remote", "--yes", "--json", "--command", statement], wranglerOpts, c));
  // The ledger is created before any file runs, so a database from before it existed bootstraps here.
  sql(`CREATE TABLE IF NOT EXISTS ${MIGRATIONS_LEDGER} (name TEXT PRIMARY KEY, applied_at TEXT NOT NULL)`);
  const applied = new Set(sqlJson(`SELECT name FROM ${MIGRATIONS_LEDGER}`).map((row) => String(row?.name ?? "")));
  const ran = [];
  for (const file of files) {
    if (file !== "0001_initial.sql" && applied.has(file)) {
      log(redact(`ok: D1 migration ${file} already applied to ${dbName}`, c));
      continue;
    }
    execLogged(exec, log, "npx", ["wrangler", "d1", "execute", dbName, "--remote", "--yes", "--file", `migrations/${file}`], wranglerOpts, c);
    const stamp = String(now()).replace(/'/g, "''");
    sql(`INSERT OR REPLACE INTO ${MIGRATIONS_LEDGER} (name, applied_at) VALUES ('${file.replace(/'/g, "''")}', '${stamp}')`);
    ran.push(file);
    log(redact(`ok: D1 migration ${file} applied to ${dbName}`, c));
  }
  return { envName, files, applied: ran };
}

/**
 * Redacted one-line diagnostic for a failed spike health probe: status and a
 * few safe headers (`server`, `cf-mitigated`, `content-type`, `location`),
 * plus whitespace-collapsed first 200 chars of the body, all passed through
 * `redact(..., c)` so echoed credentials, hostnames or ids never leak.
 */
export function formatResponseDiag(res, text, c) {
  const header = (name) => {
    try {
      const h = res?.headers;
      if (!h) return "";
      if (typeof h.get === "function") return h.get(name) || "";
      const key = Object.keys(h).find((k) => k.toLowerCase() === name);
      return key ? String(h[key] ?? "") : "";
    } catch {
      return "";
    }
  };
  const snippet = String(text ?? "").slice(0, 200).replace(/\s+/g, " ").trim();
  const raw = `status=${res?.status ?? "(none)"} server=${header("server")} cf-mitigated=${header("cf-mitigated")} content-type=${header("content-type")} location=${header("location")} body=${snippet}`;
  return redact(raw, c);
}

/**
 * Staging-only verification spikes (S1/S2/S4). Reads the Access service
 * token from the stg OpenTofu outputs (captured, never logged), verifies the
 * authenticated /api/health endpoint, then runs scripts/spike_verify.mjs
 * S2, S1 and S4 (in that order) against stg. Both token values are added to
 * `c.extraSecrets` so `redact()` strips them (and the hostnames/emails) from
 * every log line, error and summary. Refuses to run anywhere but stg.
 */
export async function runSpikes({ env, envName = "stg", exec = defaultExec, fetchFn = fetch, log = console.log, report = makeReport(env), sleep = defaultSleep, smokeRetries = 6, smokeDelayMs = 10000 } = {}) {
  if (envName !== "stg") throw new DeployError("Refusing to run spikes on prd: spikes write synthetic events and are allowed on stg only.");
  const effectiveEnv = env || process.env;
  const reportFn = effectiveEnv !== env ? makeReport(effectiveEnv) : report;
  const c = checkEnv(effectiveEnv, "stg");
  c.vaultBootstrap = effectiveEnv.OP_VAULT_BOOTSTRAP || c.vaultBootstrap || "";
  c.vaultApp = effectiveEnv.OP_VAULT_APP || c.vaultApp || "";
  const api = makeApi(effectiveEnv, fetchFn);
  let zone;
  try { zone = await findZone(api, c.host); } catch (e) { const err = new DeployError(redact(String(e?.message || e), c)); if (typeof e?.status === "number") err.status = e.status; throw err; }
  c.zoneName = zone.name || ""; c.zoneId = zone.id || ""; c.accountId = zone.account || "";
  if (c.account && zone.account && c.account !== zone.account) throw new DeployError(redact(`CLOUDFLARE_ACCOUNT_ID does not own the zone ${zone.name}. Remove the variable to use the zone's account.`, c));
  const account = c.account || zone.account;
  c.account = account;
  if (!account) throw new DeployError(redact("Could not read the account id from the zone. Set CLOUDFLARE_ACCOUNT_ID.", c));
  const creds = await r2Credentials(api, effectiveEnv, account);
  const tfEnv = { ...effectiveEnv, ...creds, CLOUDFLARE_ACCOUNT_ID: account, AWS_ENDPOINT_URL_S3: `https://${account}.r2.cloudflarestorage.com`, AWS_REGION: "auto", TF_IN_AUTOMATION: "1" };
  execLogged(exec, log, "tofu", [`-chdir=${INFRA}`, "init", "-input=false", "-reconfigure", `-backend-config=bucket=${STATE_BUCKET}`, ...backendConfigArgs("stg")], { env: tfEnv, capture: true, captureStderr: true }, c);
  const outputsText = execText(exec, "tofu", [`-chdir=${INFRA}`, "output", "-json"], { env: tfEnv, capture: true, captureStderr: true }, c);
  let outputs = {};
  try { outputs = JSON.parse(outputsText || "{}"); } catch { throw new DeployError(redact("Could not read the service token from the OpenTofu outputs (unparseable output). Run apply for stg first.", c)); }
  const clientId = outputs.service_token_client_id?.value;
  const clientSecret = outputs.service_token_client_secret?.value;
  if (!clientId || !clientSecret) throw new DeployError(redact("No service token in the stg OpenTofu outputs (service_token_client_id / service_token_client_secret missing). Run apply for stg first.", c));
  c.extraSecrets = [clientId, clientSecret, outputs.access_aud?.value, outputs.d1_database_id?.value].filter((v) => typeof v === "string" && v);
  c.clientId = clientId;
  c.clientSecret = clientSecret;

  // Authenticated health check, with the same transient TLS retry as the smoke test.
  // Read the body as text first so it can be JSON-parsed on success or logged
  // (redacted) on failure; fall back to json() only for mocks without text().
  const tryHealth = async (headers) => {
    let res;
    try {
      res = await fetchWithTransientRetry(fetchFn, `https://${c.host}/api/health`,
        { headers },
        { retries: smokeRetries, delayMs: smokeDelayMs, sleep, log: (m) => log(redact(m, c)) });
    } catch (e) {
      const diag = formatResponseDiag(null, String(e?.message || e), c);
      return { ok: false, diag, body: {}, schemaVersion: NaN, res: null, text: String(e?.message || e) };
    }
    let text = "";
    let body = {};
    if (res && typeof res.text === "function") {
      try { text = await res.text(); } catch { text = ""; }
      try { body = text ? JSON.parse(text) : {}; } catch { body = {}; }
    } else if (res && typeof res.json === "function") {
      try { body = await res.json(); text = typeof body === "string" ? body : JSON.stringify(body ?? ""); } catch { body = {}; text = ""; }
    }
    const schemaVersion = Number(body?.schema_version);
    const diag = formatResponseDiag(res, text, c);
    return { ok: Boolean(res) && res.status === 200 && body?.ok === true && schemaVersion >= 1, diag, body, schemaVersion, res, text };
  };

  const twoHeader = await tryHealth({ "CF-Access-Client-Id": clientId, "CF-Access-Client-Secret": clientSecret });
  let schemaVersion;
  let singleHeader = false;
  let twoHeaderDiag = "";
  if (twoHeader.ok) {
    schemaVersion = twoHeader.schemaVersion;
    log(redact(`ok: authenticated /api/health returned 200 (schema_version ${schemaVersion})`, c));
  } else {
    twoHeaderDiag = twoHeader.diag;
    log(redact(`two-header /api/health failed: ${twoHeaderDiag}`, c));
    const single = await tryHealth({ Authorization: JSON.stringify({ "cf-access-client-id": clientId, "cf-access-client-secret": clientSecret }) });
    if (!single.ok) {
      const diag2 = single.diag;
      log(redact(`single-header /api/health failed: ${diag2}`, c));
      throw new DeployError(redact(`Authenticated /api/health failed (two-header: ${twoHeaderDiag}; single-header: ${diag2}).`, c));
    }
    schemaVersion = single.schemaVersion;
    singleHeader = true;
    log(redact(`ok: single-header Authorization JSON /api/health returned 200 (schema_version ${schemaVersion}) after two-header failed (two-header mismatch); confirming read_service_tokens_from_header = "Authorization" behavior`, c));
  }

  const baseUrl = `https://${c.host}`;
  const singleHeaderFlag = singleHeader ? ["--single-header"] : [];
  const spikeRuns = [
    { name: "S2", args: ["scripts/spike_verify.mjs", "--url", baseUrl, "--mode", "s2", "--iterations", "20", "--rows", "50", ...singleHeaderFlag] },
    { name: "S1", args: ["scripts/spike_verify.mjs", "--url", baseUrl, "--mode", "s1", "--iterations", "100", ...singleHeaderFlag] },
    { name: "S4", args: ["scripts/spike_verify.mjs", "--url", baseUrl, "--mode", "s1", "--iterations", "5", "--single-header"] },
  ];
  const results = [];
  for (const { name, args } of spikeRuns) {
    const stdout = execLogged(exec, log, process.execPath, args,
      { cwd: APP, env: { ...effectiveEnv, CF_ACCESS_CLIENT_ID: clientId, CF_ACCESS_CLIENT_SECRET: clientSecret }, capture: true, captureStderr: true }, c);
    const tail = redact(stdout, c).split("\n").map((l) => l.trim()).filter(Boolean).slice(-2).join(" ");
    results.push({ name, tail: tail.length > 300 ? `${tail.slice(0, 300)}...` : tail });
  }
  const md = [
    "### Staging spikes (S1 / S2 / S4)",
    "",
    `- Authenticated \`/api/health\`: ok (schema_version ${schemaVersion})`,
    ...(singleHeader ? [`- Auth mode: two-header failed (${twoHeaderDiag}) while single-header Authorization JSON succeeded (two-header mismatch; confirming read_service_tokens_from_header = "Authorization"); spikes ran with --single-header.`] : []),
    ...results.map((r) => `- ${r.name}: passed${r.tail ? ` — ${r.tail}` : ""}`),
    "",
    "Spikes write synthetic events and are allowed on stg only.",
  ].join("\n");
  reportFn(redact(md, c), { comment: false });
  return { ok: true, envName: "stg", spikes: results.map((r) => r.name), results };
}

export async function run({ env, fetchFn = fetch, exec = defaultExec, log = console.log, apply = false, dryRun = false, envName = "prd", report = makeReport(env), smokeRetries = 6, smokeDelayMs = 10000, sleep = defaultSleep, migrationsDir = join(APP, "migrations"), listDir = readdirSync,
  readTemplate = () => readFileSync(join(APP, "wrangler.toml"), "utf8"), writeFile = writeFileSync, removeFile = (p) => rmSync(p, { force: true }),
  webReady: isWebReady = webReady,
  planFresh = () => {
    const plan = planPath(envName);
    return existsSync(plan) && statSync(plan).mtimeMs >= Math.max(newest(INFRA, (f) => f.endsWith(".tf")), newest(WEB), newest(SRC));
  } }) {
  const c = checkEnv(env, envName);
  c.vaultBootstrap = env.OP_VAULT_BOOTSTRAP || c.vaultBootstrap || "";
  c.vaultApp = env.OP_VAULT_APP || c.vaultApp || "";
  c.extraSecrets = secretExtras(env);
  const api = makeApi(env, fetchFn);
  const notes = [];
  const note = (m) => { const clean = redact(String(m), c); notes.push(clean); log(clean); };
  const plan = planPath(envName);
  if (!isWebReady()) throw new DeployError("web/index.html is missing. The Worker serves app/web as assets; restore it from the repository.");

  // 0. The hostname's zone must exist; it also tells us the account and a default team name, so neither is asked for.
  let zone;
  try { zone = await findZone(api, c.host); } catch (e) { const err = new DeployError(redact(String(e?.message || e), c)); if (typeof e?.status === "number") err.status = e.status; throw err; }
  c.zoneName = zone.name || ""; c.zoneId = zone.id || ""; c.accountId = zone.account || "";
  if (c.account && zone.account && c.account !== zone.account) throw new DeployError(redact(`CLOUDFLARE_ACCOUNT_ID does not own the zone ${zone.name}. Remove the variable to use the zone's account.`, c));
  c.account = c.account || zone.account;
  if (!c.account) throw new DeployError("Could not read the account id from the zone. Set CLOUDFLARE_ACCOUNT_ID.");
  env = { ...env, CLOUDFLARE_ACCOUNT_ID: c.account };
  const defaultTeam = zone.name.split(".")[0].replace(/[^a-z0-9-]/g, "").slice(0, 32);

  // 1. Zero Trust organization: use the existing team, or have OpenTofu create one.
  const org = await api(`/accounts/${c.account}/access/organizations`).catch((e) => { if (e.status === 404) return null; const err = new DeployError(redact(String(e?.message || e), c)); err.status = e.status; throw err; });
  const existingDomain = org?.auth_domain || "";
  c.teamDomain = existingDomain;

  // 2. State bucket and the S3 credentials derived from the API token. The bucket is OpenTofu's (infra/bootstrap): when it
  // is missing, the bootstrap stack creates it with local state, then moves that state into the bucket it created.
  const creds = await r2Credentials(api, env, c.account);
  const tfEnv = { ...env, ...creds, AWS_ENDPOINT_URL_S3: `https://${c.account}.r2.cloudflarestorage.com`, AWS_REGION: "auto", TF_IN_AUTOMATION: "1" };
  // The per-environment export-only token for the daily D1 backup Workflow is
  // optional: forward this environment's token (as a sensitive TF_VAR) when
  // present, never log it. Neither environment's raw export token nor the
  // legacy shared variable reaches any tofu child process.
  const d1ExportToken = envName === "stg" ? env.CLOUDFLARE_D1_EXPORT_TOKEN_STG : env.CLOUDFLARE_D1_EXPORT_TOKEN_PRD;
  delete tfEnv.CLOUDFLARE_D1_EXPORT_TOKEN_PRD;
  delete tfEnv.CLOUDFLARE_D1_EXPORT_TOKEN_STG;
  delete tfEnv.CLOUDFLARE_D1_EXPORT_TOKEN;
  if (d1ExportToken) tfEnv.TF_VAR_d1_export_token = d1ExportToken;
  const tofu = (args, opts = {}) => execLogged(exec, log, "tofu", [`-chdir=${INFRA}`, ...args], { env: tfEnv, ...opts }, c);
  const tofuText = (args, opts = {}) => execText(exec, "tofu", [`-chdir=${INFRA}`, ...args], { env: tfEnv, ...opts }, c);
  const tofuCaptured = (args, opts = {}) => execCaptured(exec, "tofu", [`-chdir=${INFRA}`, ...args], { env: tfEnv, ...opts }, c);
  const hasBucket = Boolean(await api(`/accounts/${c.account}/r2/buckets/${STATE_BUCKET}`).catch((e) => { if (e.status === 404) return null; const err = new DeployError(redact(String(e?.message || e), c)); err.status = e.status; throw err; }));
  if (hasBucket) log(redact(`ok: state bucket ${STATE_BUCKET} exists`, c));
  else if (dryRun) note(`NOTE: first deploy. The state bucket ${STATE_BUCKET} does not exist yet; this dry run creates nothing and plans against empty state. The deploy creates it.`);
  else {
    note(`${apply ? "DO" : "NOTE"}: creating the OpenTofu state bucket ${STATE_BUCKET} with infra/bootstrap (empty, private, needed before planning)`);
    const boot = (args) => execLogged(exec, log, "tofu", [`-chdir=${BOOTSTRAP}`, ...args], { env: { ...tfEnv, TF_VAR_account_id: c.account, TF_VAR_state_bucket: STATE_BUCKET } }, c);
    writeFile(BOOT_OVERRIDE, `terraform {\n  backend "local" {\n    path = "${BOOT_LOCAL_STATE.replace(/\\/g, "/")}"\n  }\n}\n`);
    try {
      boot(["init", "-input=false", "-reconfigure"]);
      boot(["apply", "-input=false", "-auto-approve"]);
    } finally { removeFile(BOOT_OVERRIDE); }
    boot(["init", "-input=false", "-migrate-state", "-force-copy", `-backend-config=bucket=${STATE_BUCKET}`]);
    removeFile(BOOT_LOCAL_STATE);
  }
  const localState = dryRun && !hasBucket;
  const init = () => tofu(["init", "-input=false", ...(localState ? ["-backend=false"] : ["-reconfigure", `-backend-config=bucket=${STATE_BUCKET}`, ...backendConfigArgs(envName)])]);

  // 3. Decide who manages the organization: OpenTofu if it created it earlier (it is in state), or if none exists yet.
  init();
  let stateAddrs = [];
  if (!localState) {
    try {
      stateAddrs = tofuCaptured(["state", "list"], { capture: true, captureStderr: true }).stdout.split("\n").map((l) => l.trim());
    } catch (e) {
      const text = [e?.stderr, e?.stdout, e?.message].filter(Boolean).join("\n");
      if (/No state file was found/i.test(text)) {
        stateAddrs = [];
        note("ok: no remote state yet (first deploy)");
      } else {
        if (e?.stderr) process.stderr.write(redact(e.stderr, c));
        throw e;
      }
    }
  }
  const inState = stateAddrs.includes(ORG_ADDR);
  const manageOrg = inState || !existingDomain;
  if (manageOrg && !c.teamName) {
    c.teamName = defaultTeam;
    if (!inState) note(`NOTE: this account has no Zero Trust team; OpenTofu will create ${c.teamName}.cloudflareaccess.com (set CLOUDFLARE_ACCESS_TEAM_NAME to choose another name)`);
  }
  if (!c.teamDomain && c.teamName) c.teamDomain = `${c.teamName}.cloudflareaccess.com`;
  const template = readTemplate();
  const vars = { env: envName, account_id: c.account, hostname: c.host, allowed_emails: JSON.stringify(c.emails), manage_org: String(manageOrg), team_name: c.teamName, team_domain: existingDomain,
    zone_id: zone.id, compatibility_date: compatibilityDate(template) };
  Object.assign(tfEnv, Object.fromEntries(Object.entries(vars).map(([k, v]) => [`TF_VAR_${k}`, v])));

  if (!apply) {
    // Validates wrangler.toml and the web/ folder the way wrangler would upload them, and writes dist/entry.js for the
    // OpenTofu plan (builds only, deploys nothing).
    const wranglerEnv = { ...env, WRANGLER_SEND_METRICS: "false" };
    delete wranglerEnv.CLOUDFLARE_D1_EXPORT_TOKEN_PRD;
    delete wranglerEnv.CLOUDFLARE_D1_EXPORT_TOKEN_STG;
    delete wranglerEnv.CLOUDFLARE_D1_EXPORT_TOKEN;
    execLogged(exec, log, "npx", ["wrangler", "deploy", "--dry-run", "--outdir", "dist"], { cwd: APP, env: wranglerEnv }, c);
    tofu(["validate"]);
    tofu(["plan", "-input=false", ...(dryRun ? ["-lock=false"] : []), `-out=${plan}`]);
    const text = redact(tofuText(["show", "-no-color", plan], { capture: true, captureStderr: true }), c);
    const destroys = planDestroys(tofuText(["show", "-json", plan], { capture: true, captureStderr: true }));
    if (destroys.length) note(`WARNING: this plan would delete or replace: ${destroys.join(", ")}. Auto-apply refuses plans like this.`);
    const mode = dryRun ? "Dry run (nothing is changed)" : "Plan";
    report(`### OpenTofu ${mode}\n\n${notes.map((n) => `- ${redact(n, c)}`).join("\n") || "- No notes."}\n\n<details open><summary>Plan</summary>\n\n\`\`\`\n${text.length > 50000 ? `${text.slice(0, 50000)}\n... truncated, see the job log` : text}\n\`\`\`\n</details>`);
    log(dryRun ? "DRY RUN: nothing was created or changed." : "PLAN ONLY: nothing but the empty state bucket was created. Review the plan above, then run with --apply.");
    return { applied: false, notes, destroys };
  }
  if (!planFresh()) throw new DeployError("No current saved plan. Run the plan first (and rerun it after any change to infra/*.tf, web/ or src/), then --apply.");
  const destroys = planDestroys(tofuText(["show", "-json", plan], { capture: true, captureStderr: true }));
  if (destroys.length && env.TOFU_ALLOW_DESTROY !== "1") throw new DeployError(redact(`Refusing to apply: the plan would delete or replace ${destroys.join(", ")}. Review it, then run locally with TOFU_ALLOW_DESTROY=1 if that is intended.`, c));
  tofu(["apply", "-input=false", plan]);

  // 3b. Idempotent post-apply D1 migrations (reusing this run's zone/account context), before the smoke test.
  await migrateD1({ env, envName, exec, fetchFn, log, migrationsDir, listDir, context: c });

  // 4. Smoke test: an unauthenticated request must be stopped by Access on both the page and the API, never served.
  // Transient TLS/custom-domain propagation (thrown errors, 525/526/530) is retried; any real response
  // (including an unblocked 200) fails immediately below, with no retry.
  for (const path of ["/", "/api/health"]) {
    let res;
    try {
      res = await fetchWithTransientRetry(fetchFn, `https://${c.host}${path}`, { redirect: "manual" },
        { retries: smokeRetries, delayMs: smokeDelayMs, sleep, log: (m) => log(redact(m, c)) });
    } catch (e) {
      throw new DeployError(redact(String(e?.message || e), c));
    }
    const loc = res.headers.get("location") || "";
    const blocked = (res.status >= 300 && res.status < 400 && loc.includes("cloudflareaccess.com")) || res.status === 401 || res.status === 403;
    if (!blocked) throw new DeployError(redact(`SECURITY: unauthenticated request to https://${c.host}${path} returned ${res.status}. Do not use the dashboard until this is fixed.`, c));
    log(redact(`ok: unauthenticated request to ${path} is blocked (${res.status})`, c));
  }
  return { applied: true, host: c.host };
}

/** Plan, then apply that saved plan, inside one Node process so `op run` (in with-settings.mjs) runs only once. */
export async function planAndApply(opts = {}) {
  await run({ ...opts, apply: false, planAndApply: false });
  return run({ ...opts, apply: true, planAndApply: false });
}

export const RECORDS_ITEM = recordsItemFor("prd");

/**
 * After an apply: store the records API's consumer credentials in 1Password, in the app vault for that
 * environment (OP_VAULT_APP_STG for stg when set, else OP_VAULT_APP; default ai-job-search[-stg]),
 * never in the deploy vault. One API Credential item, RECORDS_ITEM: the hostname,
 * the Access service token's client id (username) and secret (credential, read from the encrypted OpenTofu state),
 * and its valid-from and expiry dates from Cloudflare. An older copy is archived. Never logs a secret.
 */
export async function storeRecordsCredentials({ env, fetchFn = fetch, exec = defaultExec, log = console.log, envName = "prd", writeFile = writeFileSync, removeFile = (p) => rmSync(p, { force: true }), tmpDir = tmpdir() }) {
  const c = checkEnv(env, envName);
  const vault = recordsVaultFor(env, envName);
  if (vault === (env.OP_VAULT_BOOTSTRAP || "ai-job-search-bootstrap")) throw new DeployError("OP_VAULT_APP must differ from OP_VAULT_BOOTSTRAP: agents read the app vault and must never see the deploy token.");
  c.vaultBootstrap = env.OP_VAULT_BOOTSTRAP || ""; c.vaultApp = vault;
  const api = makeApi(env, fetchFn);
  let zone;
  try { zone = await findZone(api, c.host); } catch (e) { const err = new DeployError(redact(String(e?.message || e), c)); if (typeof e?.status === "number") err.status = e.status; throw err; }
  c.zoneName = zone.name || ""; c.zoneId = zone.id || ""; c.accountId = zone.account || "";
  const account = c.account || zone.account;
  c.account = account;
  const creds = await r2Credentials(api, env, account);
  const tfEnv = { ...env, ...creds, CLOUDFLARE_ACCOUNT_ID: account, AWS_ENDPOINT_URL_S3: `https://${account}.r2.cloudflarestorage.com`, AWS_REGION: "auto", TF_IN_AUTOMATION: "1" };
  const tofu = (args, opts = {}) => execLogged(exec, log, "tofu", [`-chdir=${INFRA}`, ...args], { env: tfEnv, ...opts }, c);
  tofu(["init", "-input=false", "-reconfigure", `-backend-config=bucket=${STATE_BUCKET}`, ...backendConfigArgs(envName)]);
  const outputs = JSON.parse(execText(exec, "tofu", [`-chdir=${INFRA}`, "output", "-json"], { env: tfEnv, capture: true, captureStderr: true }, c) || "{}");
  const clientId = outputs.service_token_client_id?.value, secret = outputs.service_token_client_secret?.value;
  if (!clientId || !secret) throw new DeployError("No service token in the OpenTofu outputs. Run `mise run apply --confirm-apply` first.");
  const tokens = await api(`/accounts/${account}/access/service_tokens?per_page=100`);
  const st = (tokens || []).find((t) => t.client_id === clientId) || {};
  const day = (v) => (v ? String(v).slice(0, 10) : "");
  const fields = [
    { id: "username", label: "username", type: "STRING", value: clientId },
    { id: "credential", label: "credential", type: "CONCEALED", value: secret },
    { id: "hostname", label: "hostname", type: "STRING", value: c.host },
    ...(day(st.created_at) ? [{ id: "validFrom", label: "valid from", type: "DATE", value: day(st.created_at) }] : []),
    ...(day(st.expires_at) ? [{ id: "expires", label: "expires", type: "DATE", value: day(st.expires_at) }] : []),
  ];
  const itemName = recordsItemFor(envName);
  const snapshot = getVaultSnapshot(vault, { exec, createIfMissing: true });
  if (snapshot.some((it) => it && (typeof it === "string" ? it === itemName : it.title === itemName))) {
    exec("op", ["item", "delete", itemName, "--vault", vault, "--archive"], { capture: true, captureStderr: true });
  }
  const tmpTemplate = join(tmpDir, `op-records-${randomBytes(8).toString("hex")}.json`);
  try {
    writeFile(tmpTemplate, JSON.stringify({ title: itemName, category: "API_CREDENTIAL", fields }), { encoding: "utf8", mode: 0o600 });
    exec("op", ["item", "create", "--vault", vault, "--template", tmpTemplate], { capture: true, captureStderr: true });
  } finally {
    removeFile(tmpTemplate);
  }
  log(redact(`stored ${itemName} in vault ${vault}${day(st.expires_at) ? ` (service token expires ${day(st.expires_at)})` : ""}. Give agents a read-only service account on that vault only.`, c));
  return { vault, item: itemName, expires: day(st.expires_at) };
}

export function defaultExec(cmd, args, { cwd, env, capture, captureStderr, captureResult, input, shell } = {}) {
  const useShell = shell ?? (process.platform === "win32" && cmd === "npx");
  const r = spawnSync(cmd, args, { cwd, env, input, shell: useShell, encoding: "utf8", stdio: [input === undefined ? "ignore" : "pipe", capture || captureResult ? "pipe" : "inherit", captureStderr || captureResult ? "pipe" : "inherit"] });
  if (r.error?.code === "ENOENT") throw new DeployError(`${cmd} is not installed (see app/DEPLOY.md)`);
  if (captureResult) return { stdout: r.stdout || "", stderr: r.stderr || "", status: r.status ?? 1 };
  if (r.status !== 0) {
    const err = new DeployError(`${cmd} ${args.filter((a) => !a.startsWith("-chdir")).slice(0, 3).join(" ")} failed`);
    err.stderr = r.stderr || ""; err.stdout = r.stdout || ""; err.status = r.status;
    throw err;
  }
  return r.stdout;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const argv = process.argv.slice(2);
  const main = async () => {
    const { apply, dryRun, recordsCredentials, planAndApply: doPlanAndApply, migrate, spikes, envName } = parseArgs(argv);
    if (argv.includes("--preflight")) return preflight(process.env, { envName });
    if (argv.includes("--preflight-names")) return preflightNames(process.env, makeReport(process.env), envName);
    if (argv.includes("--preflight-token")) return preflightToken(process.env, { envName });
    if (spikes) return runSpikes({ env: process.env, envName });
    if (migrate) return migrateD1({ env: process.env, envName });
    if (recordsCredentials) return storeRecordsCredentials({ env: process.env, envName });
    if (doPlanAndApply) return planAndApply({ env: process.env, envName });
    return run({ env: process.env, apply, dryRun, envName });
  };
  main().catch((e) => {
    // Last boundary before stderr: redact with whatever the environment knows (run()/preflight already redact with the fuller context).
    const cliC = { host: hostFor(process.env, "prd"), hostname: hostFor(process.env, "prd"), hostStg: hostFor(process.env, "stg"), hostnameStg: hostFor(process.env, "stg"),
      hostnames: [hostFor(process.env, "prd"), hostFor(process.env, "stg")].filter(Boolean),
      emails: (process.env.CLOUDFLARE_ACCESS_ALLOWED_EMAILS || "").split(",").map((s) => s.trim()).filter(Boolean),
      account: process.env.CLOUDFLARE_ACCOUNT_ID || "", teamName: (process.env.CLOUDFLARE_ACCESS_TEAM_NAME || "").toLowerCase(),
      vaultBootstrap: process.env.OP_VAULT_BOOTSTRAP || "", vaultApp: process.env.OP_VAULT_APP || process.env.OP_VAULT_APP_STG || "",
      extraSecrets: secretExtras(process.env) };
    const message = redact(String(e?.message ?? e), cliC);
    console.error(e instanceof DeployError ? `error: ${message}` : message);
    process.exit(1);
  });
}
