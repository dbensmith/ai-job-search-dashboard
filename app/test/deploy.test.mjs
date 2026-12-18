import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { checkEnv, compatibilityDate, run, DeployError, STATE_BUCKET, envProblems, secretsMode, preflightNames, preflightToken, preflight, planDestroys, redact, secretExtras, makeApi, parseArgs, planPath, planAndApply, stgHostname, hostFor, recordsItemFor, recordsVaultFor, getVaultSnapshot, storeRecordsCredentials, RECORDS_ITEM, defaultExec, migrateD1, runSpikes, fetchWithTransientRetry } from "../deploy/deploy.mjs";
import { buildAuthHeaders, runSpikeS1, runSpikeS2, parseArgs as parseSpikeArgs, SpikeError } from "../scripts/spike_verify.mjs";
import { runApply, parseApplyArgs } from "../scripts/apply.mjs";

// Shared fixture values: change them here, not in each test.
const HOST = "dashboard.example.com", ZONE = "example.com", TEAM = "example", EMAIL = "me@example.com";
const STG_HOST = "dashboard-stg.example.com", ZONE_ID = "zoneid", TEAM_DOMAIN = "team.cloudflareaccess.com", VAULT_BOOT = "vault-bootstrap-fake", VAULT_APP = "vault-app-fake";
const env = { CLOUDFLARE_API_TOKEN: "SECRET-TOKEN-123", CLOUDFLARE_ACCOUNT_ID: "acct", CLOUDFLARE_HOSTNAME: HOST.replace("dashboard", "Dashboard"), CLOUDFLARE_ACCESS_ALLOWED_EMAILS: `${EMAIL}, you@example.com` };
const template = readFileSync(new URL("../wrangler.toml", import.meta.url), "utf8");

// Fake Cloudflare API + site. orgDomain: existing Zero Trust auth domain, or null for none.
function fetcher({ orgDomain = "team.cloudflareaccess.com", siteStatus = 302, apiStatus = siteStatus, zone = ZONE, zoneAccount = "acct", fail = [], domains = [], dns = [], bucket = true } = {}) {
  return async (url) => {
    const u = String(url);
    const ok = (result) => new Response(JSON.stringify({ success: true, result }), { status: 200 });
    const denied = (m = "forbidden") => new Response(JSON.stringify({ success: false, errors: [{ message: m }] }), { status: 403 });
    if (fail.some((f) => u.includes(f))) return denied("Authentication error");
    if (u.endsWith("/access/organizations")) return orgDomain ? ok({ auth_domain: orgDomain }) : new Response(JSON.stringify({ success: false, errors: [{ message: "not found" }] }), { status: 404 });
    if (u.includes("/zones?name=")) return ok(u.endsWith(`=${zone}`) ? [{ id: "zone-id", name: zone, account: { id: zoneAccount } }] : []);
    if (u.endsWith("/user/tokens/verify")) return ok({ id: "token-id-1", status: "active" });
    if (u.includes("/workers/domains")) return ok(domains);
    if (u.includes("/dns_records")) return ok(dns);
    if (u.endsWith(`/r2/buckets/${STATE_BUCKET}`)) return bucket ? ok({ name: STATE_BUCKET }) : new Response(JSON.stringify({ success: false, errors: [{ message: "The specified bucket does not exist." }] }), { status: 404 });
    if (/\/(workers\/scripts|r2\/buckets|workers\/routes|access\/apps|access\/service_tokens|d1\/database|workflows)/.test(u)) return ok([]);
    const status = u.endsWith("/api/health") ? apiStatus : siteStatus;
    return new Response("", { status, headers: { location: "https://team.cloudflareaccess.com/login" } });
  };
}

function harness({ destroys = [], state = "", teamDomain = "team.cloudflareaccess.com" } = {}) {
  const cmds = []; const files = {};
  const exec = (cmd, args, opts = {}) => {
    cmds.push({ line: [cmd, ...args].join(" "), cmd, args: [...args], env: opts.env, opts });
    if (args.includes("state")) return state;
    if (args.includes("show") && args.includes("-json")) return JSON.stringify({ resource_changes: destroys.map((address) => ({ address, change: { actions: ["delete"] } })) });
    if (args.includes("show")) return `Plan for ${HOST} allowing ${EMAIL}`;
    return "";
  };
  const removed = [];
  return { cmds, files, removed, exec, writeFile: (p, t) => { files[p] = t; }, removeFile: (p) => { removed.push(p); } };
}
const base = (h, extra = {}) => ({ env, log: () => {}, exec: h.exec, writeFile: h.writeFile, removeFile: h.removeFile, readTemplate: () => template, fetchFn: fetcher(), webReady: () => true, planFresh: () => true, ...extra });
const tofuCmds = (h) => h.cmds.filter((c) => c.line.startsWith("tofu"));
const t0 = (h) => tofuCmds(h).at(-1).env;
// Command lines and file paths use the platform separator; compare them as POSIX paths.
const posix = (p) => String(p).replace(/\\/g, "/");

test("environment is validated", () => {
  assert.throws(() => checkEnv({}), /Missing environment variables/);
  assert.throws(() => checkEnv({ ...env, CLOUDFLARE_HOSTNAME: "nope" }), DeployError);
  assert.throws(() => checkEnv({ ...env, CLOUDFLARE_ACCESS_ALLOWED_EMAILS: "not-an-email" }), DeployError);
  assert.throws(() => checkEnv({ ...env, CLOUDFLARE_ACCESS_TEAM_NAME: "Bad Name!" }), DeployError);
  assert.equal(checkEnv(env).host, HOST);
});

test("plan mode: existing bucket and team, only init/validate/plan", async () => {
  const h = harness(); const logs = [];
  const r = await run(base(h, { log: (m) => logs.push(m) }));
  assert.equal(r.applied, false);
  assert.ok(!h.cmds.some((c) => /bucket create| apply |wrangler deploy(?! --dry-run)/.test(c.line)));
  assert.ok(h.cmds.some((c) => c.line.includes("wrangler deploy --dry-run --outdir dist")), "validates the static bundle before planning");
  assert.equal(t0(h).TF_VAR_zone_id, "zone-id");
  assert.equal(t0(h).TF_VAR_compatibility_date, compatibilityDate(template));
  assert.equal(t0(h).TF_VAR_env, "prd");
  const t = tofuCmds(h);
  assert.ok(t[0].line.includes(" init ") && t[0].line.includes(`-backend-config=bucket=${STATE_BUCKET}`));
  assert.ok(!t[0].line.includes("-backend-config=key="), "prd keeps the default state key");
  assert.equal(t[0].env.AWS_ENDPOINT_URL_S3, "https://acct.r2.cloudflarestorage.com");
  assert.equal(t[0].env.AWS_ACCESS_KEY_ID, "token-id-1");
  assert.equal(t[0].env.AWS_SECRET_ACCESS_KEY, createHash("sha256").update("SECRET-TOKEN-123").digest("hex"));
  assert.ok(t.some((c) => c.line.includes(" validate")) && t.some((c) => c.line.includes(" plan ")));
  assert.equal(t.at(-1).env.TF_VAR_manage_org, "false");
  assert.equal(t.at(-1).env.TF_VAR_team_domain, "team.cloudflareaccess.com");
  assert.deepEqual(Object.keys(h.files), [], "plan writes no files");
  assert.ok(!logs.join("\n").includes("SECRET-TOKEN"));
});

test("--env stg: separate state key, plan file, and TF_VAR_env", async () => {
  const h = harness();
  await run(base(h, { envName: "stg" }));
  const t = tofuCmds(h);
  assert.ok(t[0].line.includes(`-backend-config=bucket=${STATE_BUCKET}`));
  assert.ok(t[0].line.includes("-backend-config=key=ai-job-search/stg.tfstate"));
  assert.ok(t.some((c) => posix(c.line).includes("dashboard-stg.tfplan")), t.map((c) => c.line).join("\n"));
  assert.ok(!t.some((c) => posix(c.line).includes("dashboard.tfplan") && !posix(c.line).includes("dashboard-stg.tfplan")));
  assert.equal(t.at(-1).env.TF_VAR_env, "stg");
  assert.equal(t.at(-1).env.TF_VAR_hostname, "dashboard-stg.example.com", "stg deploys on the derived hostname");
  assert.match(planPath("stg"), /dashboard-stg\.tfplan$/);
  assert.match(planPath("prd"), /dashboard\.tfplan$/);
});

test("preflight with --env stg probes the stg hostname's zone", async () => {
  const { r, report } = reports();
  await preflightToken(env, { fetchFn: fetcher(), report, envName: "stg" });
  assert.match(r[0], /Zone found/);
  const bad = reports();
  assert.throws(() => preflightNames({ ...env, CLOUDFLARE_HOSTNAME_STG: "bad host" }, bad.report, "stg"), /CLOUDFLARE_HOSTNAME_STG/);
});

test("per-environment D1 export tokens forward only to their own env; the legacy shared variable forwards nothing", async () => {
  const forwardedFor = async (extraEnv, envName) => {
    const h = harness();
    await run(base(h, { env: { ...env, ...extraEnv }, envName }));
    return tofuCmds(h).at(-1).env.TF_VAR_d1_export_token;
  };
  assert.equal(await forwardedFor({}, "prd"), undefined, "unset forwards nothing");
  assert.equal(await forwardedFor({ CLOUDFLARE_D1_EXPORT_TOKEN_PRD: "export-prd-fake" }, "prd"), "export-prd-fake");
  assert.equal(await forwardedFor({ CLOUDFLARE_D1_EXPORT_TOKEN_STG: "export-stg-fake" }, "stg"), "export-stg-fake");
  assert.equal(await forwardedFor({ CLOUDFLARE_D1_EXPORT_TOKEN_STG: "export-stg-fake" }, "prd"), undefined, "the stg token never forwards to prd");
  assert.equal(await forwardedFor({ CLOUDFLARE_D1_EXPORT_TOKEN_PRD: "export-prd-fake" }, "stg"), undefined, "the prd token never forwards to stg");
  assert.equal(await forwardedFor({ CLOUDFLARE_D1_EXPORT_TOKEN: "export-legacy-fake" }, "prd"), undefined, "the legacy shared variable is ignored");
  assert.equal(await forwardedFor({ CLOUDFLARE_D1_EXPORT_TOKEN: "export-legacy-fake" }, "stg"), undefined, "the legacy shared variable is ignored for stg too");

  const set = harness(); const logs = [];
  await run(base(set, { env: { ...env, CLOUDFLARE_D1_EXPORT_TOKEN_PRD: "export-prd-fake" }, log: (m) => logs.push(m) }));
  assert.ok(!logs.join("\n").includes("export-prd-fake"), "the export token is never logged");

  // No raw export token reaches any tofu child process: only the target env's
  // TF_VAR is set, and wrangler's child env has neither export token.
  const both = harness();
  await run(base(both, { env: { ...env,
    CLOUDFLARE_D1_EXPORT_TOKEN_PRD: "export-prd-fake",
    CLOUDFLARE_D1_EXPORT_TOKEN_STG: "export-stg-fake",
    CLOUDFLARE_D1_EXPORT_TOKEN: "export-legacy-fake" } }));
  for (const c of tofuCmds(both)) {
    assert.equal(c.env.CLOUDFLARE_D1_EXPORT_TOKEN_PRD, undefined, "raw prd export token never reaches tofu");
    assert.equal(c.env.CLOUDFLARE_D1_EXPORT_TOKEN_STG, undefined, "raw stg export token never reaches tofu");
    assert.equal(c.env.CLOUDFLARE_D1_EXPORT_TOKEN, undefined, "legacy shared token never reaches tofu");
  }
  assert.equal(tofuCmds(both).at(-1).env.TF_VAR_d1_export_token, "export-prd-fake", "only the target env's token is forwarded");
  const wranglerEnv = both.cmds.find((c) => c.line.includes("wrangler deploy --dry-run")).env;
  for (const name of ["CLOUDFLARE_D1_EXPORT_TOKEN_PRD", "CLOUDFLARE_D1_EXPORT_TOKEN_STG", "CLOUDFLARE_D1_EXPORT_TOKEN"]) {
    assert.equal(wranglerEnv[name], undefined, `${name} never reaches wrangler`);
  }

  // A failing tofu that echoes every secret is redacted in logs and in the
  // thrown DeployError (including stdout/stderr the error carries).
  const secretValues = ["export-prd-fake", "export-stg-fake", "SECRET-TOKEN-123", "tf-encryption-fake"];
  const noise = `leak ${secretValues.join(" ")}`;
  const failing = harness();
  const exec = (cmd, args, opts = {}) => {
    failing.cmds.push({ line: [cmd, ...args].join(" "), cmd, args: [...args], env: opts.env, opts });
    if (args.includes("show") && args.includes("-json")) return JSON.stringify({ resource_changes: [] });
    if (args.includes("state")) return "";
    if (cmd === "tofu" && args.includes("plan")) return { stdout: `stdout ${noise}`, stderr: `stderr ${noise}`, status: 1 };
    return "";
  };
  const failLogs = []; let caught;
  await assert.rejects(
    run(base(failing, { exec, log: (m) => failLogs.push(String(m)), env: { ...env,
      CLOUDFLARE_D1_EXPORT_TOKEN_PRD: "export-prd-fake",
      CLOUDFLARE_D1_EXPORT_TOKEN_STG: "export-stg-fake",
      TF_ENCRYPTION: "tf-encryption-fake" } })),
    (e) => { caught = e; return e instanceof DeployError; });
  for (const v of secretValues) {
    assert.ok(!caught.message.includes(v), `thrown error leaked ${v}`);
    assert.ok(!String(caught.stderr || "").includes(v), `stderr leaked ${v}`);
    assert.ok(!String(caught.stdout || "").includes(v), `stdout leaked ${v}`);
    assert.ok(!failLogs.join("\n").includes(v), `log leaked ${v}`);
  }
});

test("parseArgs: defaults to prd, accepts stg (both forms), rejects anything else", () => {
  assert.deepEqual(parseArgs([]), { apply: false, dryRun: false, recordsCredentials: false, planAndApply: false, migrate: false, spikes: false, envName: "prd" });
  assert.equal(parseArgs(["--migrate"]).migrate, true);
  assert.equal(parseArgs(["--spikes", "--env", "stg"]).spikes, true);
  assert.equal(parseArgs(["--env", "stg"]).envName, "stg");
  assert.equal(parseArgs(["--env=stg"]).envName, "stg");
  assert.equal(parseArgs(["--apply", "--dry-run", "--env", "prd"]).apply, true);
  assert.equal(parseArgs(["--plan-and-apply"]).planAndApply, true);
  assert.throws(() => parseArgs(["--env", "foo"]), DeployError);
  assert.throws(() => parseArgs(["--env"]), DeployError);
});

test("stg hostname: derived one label deep, overridable, validated and redacted", () => {
  assert.equal(stgHostname("dashboard.example.com"), "dashboard-stg.example.com");
  assert.equal(stgHostname("example.com"), "example-stg.com");
  assert.equal(hostFor(env, "prd"), HOST);
  assert.equal(hostFor(env, "stg"), "dashboard-stg.example.com");
  assert.equal(hostFor({ ...env, CLOUDFLARE_HOSTNAME_STG: "stage.example.com" }, "stg"), "stage.example.com");
  assert.equal(checkEnv(env, "stg").host, "dashboard-stg.example.com");
  assert.equal(checkEnv({ ...env, CLOUDFLARE_HOSTNAME_STG: "stage.example.com" }, "stg").host, "stage.example.com");
  assert.equal(checkEnv({ ...env, CLOUDFLARE_HOSTNAME_STG: "stage.example.com" }, "prd").host, HOST);
  assert.deepEqual(envProblems({ ...env, CLOUDFLARE_HOSTNAME_STG: "https://bad.example.com" }).map((p) => p.name), ["CLOUDFLARE_HOSTNAME_STG"]);
  assert.deepEqual(envProblems({ ...env, CLOUDFLARE_HOSTNAME_STG: "stage.example.com" }), []);
  assert.throws(() => checkEnv({ ...env, CLOUDFLARE_HOSTNAME_STG: "bad host" }, "stg"), /CLOUDFLARE_HOSTNAME_STG/);
  assert.equal(recordsItemFor("prd"), "ai-job-search-records-prd");
  assert.equal(recordsItemFor("stg"), "ai-job-search-records-stg");
  assert.equal(recordsItemFor(), RECORDS_ITEM);
  assert.equal(recordsVaultFor({ OP_VAULT_APP: "app-prd" }), "app-prd");
  assert.equal(recordsVaultFor({ OP_VAULT_APP: "app-prd", OP_VAULT_APP_STG: "app-stg" }, "stg"), "app-stg");
  assert.equal(recordsVaultFor({ OP_VAULT_APP: "app-prd" }, "stg"), "app-prd", "stg falls back to OP_VAULT_APP");
  assert.equal(recordsVaultFor({}, "stg"), "ai-job-search-stg");
  assert.equal(recordsVaultFor({}), "ai-job-search");
  const c = checkEnv({ ...env, CLOUDFLARE_HOSTNAME_STG: "stage.example.com" }, "stg");
  assert.equal(redact(`stage.example.com ${HOST} ${EMAIL}`, c), "*** *** ***", "both hostnames redact");
});

test("--plan-and-apply: plans first, then applies the saved plan in one call", async () => {
  const h = harness();
  const r = await planAndApply(base(h));
  assert.equal(r.applied, true);
  const lines = h.cmds.map((c) => c.line);
  const planIdx = lines.findIndex((l) => l.includes(" plan ") && l.includes("dashboard.tfplan"));
  const applyIdx = lines.findIndex((l) => / apply -input=false .*dashboard\.tfplan$/.test(l));
  assert.ok(planIdx !== -1 && applyIdx > planIdx, lines.join("\n"));
  assert.equal(lines.filter((l) => l.includes("wrangler deploy --dry-run")).length, 1, "wrangler validation runs only in the plan phase");
});

test("missing state bucket: the bootstrap stack creates it with local state, then moves that state into it", async () => {
  const h = harness();
  await run(base(h, { fetchFn: fetcher({ bucket: false }) }));
  const boot = h.cmds.filter((c) => posix(c.line).includes("/infra/bootstrap "));
  assert.deepEqual(boot.map((c) => posix(c.line).split("/infra/bootstrap ")[1]), [
    "init -input=false -reconfigure", "apply -input=false -auto-approve",
    `init -input=false -migrate-state -force-copy -backend-config=bucket=${STATE_BUCKET}`]);
  assert.equal(boot[1].env.TF_VAR_account_id, "acct");
  assert.equal(boot[1].env.AWS_ACCESS_KEY_ID, "token-id-1");
  const override = Object.entries(h.files).find(([p]) => posix(p).endsWith("bootstrap/backend_override.tf"));
  assert.match(override[1], /backend "local"/);
  assert.match(override[1], /path = "[^"]*\/bootstrap\/bootstrap\.tfstate"/);
  assert.ok(!override[1].includes("\\"), "Windows backslashes are normalized so OpenTofu sees no invalid escape sequence");
  assert.deepEqual(h.removed.map((p) => posix(p).split("/").slice(-2).join("/")), ["bootstrap/backend_override.tf", "bootstrap/bootstrap.tfstate"]);
  assert.ok(!h.cmds.some((c) => /wrangler r2/.test(c.line)), "wrangler no longer touches the bucket");
  const main = tofuCmds(h).find((c) => !posix(c.line).includes("/bootstrap") && c.line.includes(" init "));
  assert.ok(main.line.includes(`-backend-config=bucket=${STATE_BUCKET}`));
});

test("existing state bucket: the bootstrap stack does not run", async () => {
  const h = harness();
  await run(base(h));
  assert.ok(!h.cmds.some((c) => c.line.includes("/bootstrap")));
});

test("account id and team name default from the hostname's zone", async () => {
  const h = harness(); const { CLOUDFLARE_ACCOUNT_ID, ...bare } = env;
  await run(base(h, { env: bare, fetchFn: fetcher({ orgDomain: null, zoneAccount: "zone-acct" }) }));
  const last = tofuCmds(h).at(-1).env;
  assert.equal(last.TF_VAR_account_id, "zone-acct");
  assert.equal(last.AWS_ENDPOINT_URL_S3, "https://zone-acct.r2.cloudflarestorage.com");
  assert.equal(last.TF_VAR_team_name, TEAM);
  assert.equal(h.cmds.find((c) => c.line.includes("wrangler")).env.CLOUDFLARE_ACCOUNT_ID, "zone-acct");
});

test("hostname without a zone, or an account that does not own it, stops before anything runs", async () => {
  const h = harness();
  await assert.rejects(run(base(h, { fetchFn: fetcher({ zone: "other.net" }) })), /No Cloudflare zone/);
  await assert.rejects(run(base(h, { fetchFn: fetcher({ zoneAccount: "someone-else" }) })), /does not own/);
  assert.equal(h.cmds.length, 0);
});

test("no Zero Trust team: OpenTofu creates the named one", async () => {
  const h2 = harness();
  await run(base(h2, { fetchFn: fetcher({ orgDomain: null }), env: { ...env, CLOUDFLARE_ACCESS_TEAM_NAME: "Benj" } }));
  const last = tofuCmds(h2).at(-1).env;
  assert.equal(last.TF_VAR_manage_org, "true");
  assert.equal(last.TF_VAR_team_name, "benj");
});

test("team already created by OpenTofu stays managed on later runs", async () => {
  const h = harness({ state: "cloudflare_zero_trust_organization.org\ncloudflare_workers_script.dashboard\n" });
  await run(base(h));
  assert.equal(tofuCmds(h).at(-1).env.TF_VAR_manage_org, "true");
});

test("empty remote state on first deploy: 'No state file was found' is treated as not in state", async () => {
  const h = harness();
  const stateOpts = [];
  const exec = (cmd, args, opts = {}) => {
    if (cmd === "tofu" && args.includes("state") && args.includes("list")) {
      stateOpts.push(opts);
      h.cmds.push({ line: [cmd, ...args].join(" "), env: opts.env });
      const e = new DeployError("tofu state list failed");
      e.stderr = "Error: No state file was found";
      e.stdout = "";
      throw e;
    }
    return h.exec(cmd, args, opts);
  };
  const logs = [];
  const r = await run(base(h, { exec, log: (m) => logs.push(String(m)) }));
  assert.equal(r.applied, false);
  assert.match(logs.join("\n"), /no remote state yet/, "the empty-state fallback is logged cleanly");
  assert.equal(stateOpts.length, 1);
  assert.equal(stateOpts[0].capture, true);
  assert.equal(stateOpts[0].captureStderr, true);
  // An existing Zero Trust team that is not in (empty) state stays unmanaged.
  assert.equal(tofuCmds(h).at(-1).env.TF_VAR_manage_org, "false");
});

test("empty remote state: a real 'tofu state list' failure still throws and writes stderr", async () => {
  const h = harness();
  const exec = (cmd, args, opts = {}) => {
    if (cmd === "tofu" && args.includes("state") && args.includes("list")) {
      h.cmds.push({ line: [cmd, ...args].join(" "), env: opts.env });
      const e = new DeployError("tofu state list failed");
      e.stderr = "Error: failed to decrypt state";
      e.stdout = "";
      throw e;
    }
    return h.exec(cmd, args, opts);
  };
  const originalWrite = process.stderr.write;
  let written = "";
  process.stderr.write = (chunk) => { written += String(chunk); return true; };
  try {
    await assert.rejects(run(base(h, { exec })), (e) => e.stderr === "Error: failed to decrypt state");
  } finally {
    process.stderr.write = originalWrite;
  }
  assert.equal(written, "Error: failed to decrypt state");
});

test("remote tofu init includes -reconfigure for prd and stg in run()", async () => {
  for (const envName of ["prd", "stg"]) {
    const h = harness();
    await run(base(h, { envName }));
    const initCmd = tofuCmds(h).find((c) => c.line.includes(" init "));
    assert.ok(initCmd, `${envName}: tofu init ran`);
    assert.ok(initCmd.line.includes("-reconfigure"), `${envName}: init includes -reconfigure: ${initCmd.line}`);
    assert.ok(initCmd.line.includes(`-backend-config=bucket=${STATE_BUCKET}`), `${envName}: init keeps the state bucket`);
    if (envName === "stg") assert.ok(initCmd.line.includes("-backend-config=key=ai-job-search/stg.tfstate"));
    else assert.ok(!initCmd.line.includes("-backend-config=key="), "prd keeps the default state key");
  }
});

test("apply refuses without a fresh saved plan", async () => {
  const h = harness();
  await assert.rejects(run(base(h, { apply: true, planFresh: () => false })), /saved plan/);
  assert.ok(!h.cmds.some((c) => / apply |wrangler deploy(?! --dry-run)/.test(c.line)));
});

test("apply: applies exactly the saved plan, with the settings as variables, and never runs wrangler deploy", async () => {
  const h = harness();
  const r = await run(base(h, { apply: true }));
  assert.equal(r.applied, true);
  const lines = h.cmds.map((c) => c.line);
  assert.ok(lines.some((l) => / apply -input=false .*dashboard\.tfplan$/.test(l)), lines.join("\n"));
  const t = tofuCmds(h)[0].env;
  assert.equal(t.TF_VAR_hostname, HOST);
  assert.equal(t.TF_VAR_allowed_emails, '["me@example.com","you@example.com"]');
  assert.ok(!lines.some((l) => /wrangler deploy/.test(l)), "the apply step never runs wrangler deploy (bundle validation is plan-only)");
  assert.ok(lines.some((l) => l.includes("wrangler d1 execute job-search-data-prd --remote --yes --file migrations/0001_initial.sql")), "post-apply D1 migrations run automatically after tofu apply");
});

test("the dashboard page must be present before any plan or apply", async () => {
  const h = harness();
  await assert.rejects(run(base(h, { webReady: () => false })), /web\/index\.html/);
  assert.equal(h.cmds.length, 0);
});

test("fails loudly if the page is served without Access", async () => {
  const h = harness();
  await assert.rejects(run(base(h, { apply: true, fetchFn: fetcher({ siteStatus: 200 }) })), /SECURITY/);
});

test("fails loudly if /api/health answers anonymously even when / is blocked", async () => {
  const h = harness();
  await assert.rejects(run(base(h, { apply: true, fetchFn: fetcher({ siteStatus: 302, apiStatus: 200 }) })), /SECURITY: unauthenticated request to https:\/\/\*\*\*\/api\/health returned 200/);
});

test("wrangler.toml runs the Worker first for the API and serves the static site folder otherwise", () => {
  assert.match(compatibilityDate(template), /^\d{4}-\d{2}-\d{2}$/);
  assert.equal(compatibilityDate(template), "2026-11-01");
  assert.match(template, /main = "src\/entry\.mjs"/);
  assert.match(template, /directory = "web"/);
  assert.match(template, /binding = "ASSETS"/);
  assert.match(template, /run_worker_first = \["\/api\/\*"\]/);
  assert.doesNotMatch(template, /d1_databases|migrations_dir/);
});

const quiet = () => {};
const reports = () => { const r = []; return { r, report: (m) => r.push(m) }; };

test("every missing or invalid setting is listed at once, with where to set it", () => {
  const p = envProblems({ CLOUDFLARE_HOSTNAME: "https://x", CLOUDFLARE_ACCESS_ALLOWED_EMAILS: "" });
  assert.deepEqual(p.map((x) => x.name), ["CLOUDFLARE_API_TOKEN", "CLOUDFLARE_HOSTNAME", "CLOUDFLARE_ACCESS_ALLOWED_EMAILS"]);
  assert.deepEqual(envProblems(env), []);
});

test("mode selection: OP_VAULT_BOOTSTRAP switches to 1Password; unset is plain environment variables", () => {
  assert.equal(secretsMode({}), "env");
  assert.equal(secretsMode({ CLOUDFLARE_API_TOKEN: "x", OP_VAULT_BOOTSTRAP: "" }), "env");
  assert.equal(secretsMode({ OP_VAULT_BOOTSTRAP: "ops" }), "onepassword");
});

test("1Password mode: values arrive loaded by op run; a missing one is fixed in the item, not GitHub", () => {
  const loaded = { OP_VAULT_BOOTSTRAP: "ops", ...env };
  assert.deepEqual(envProblems(loaded), []);
  const p = envProblems({ ...loaded, CLOUDFLARE_HOSTNAME: "https://x", CLOUDFLARE_API_TOKEN: "" });
  assert.deepEqual(p.map((x) => x.name), ["CLOUDFLARE_API_TOKEN", "CLOUDFLARE_HOSTNAME"]);
  assert.ok(p.every((x) => x.kind === "environment" && /\(vault ops\)/.test(x.fix)));
  assert.match(p[0].fix, /item ai-job-search-cloudflare-deploy-token /);
  assert.match(p[1].fix, /item ai-job-search-deploy-settings /);
});

test("preflight names report which mode is active and which names are absent in it", () => {
  const gh = reports();
  assert.throws(() => preflightNames({ GITHUB_REPOSITORY: "me/repo" }, gh.report), /CLOUDFLARE_API_TOKEN/);
  assert.match(gh.r[0], /OP_VAULT_BOOTSTRAP not set/);
  assert.match(gh.r[0], /settings\/secrets\/actions\/new/);
  const op = reports();
  assert.throws(() => preflightNames({ OP_VAULT_BOOTSTRAP: "opsvaultfake", GITHUB_REPOSITORY: "me/repo", ...env, CLOUDFLARE_HOSTNAME: "" }, op.report), /CLOUDFLARE_HOSTNAME/);
  assert.match(op.r[0], /1Password \(OP_VAULT_BOOTSTRAP, read by op run from app\/1password\.env\)/);
  assert.doesNotMatch(op.r[0], /opsvaultfake/, "the vault name itself never reaches the summary/comment");
  assert.doesNotMatch(op.r[0], /OP_VAULT_BOOTSTRAP=/);
  assert.doesNotMatch(op.r[0], /actions\/new/); // nothing to set in GitHub
  const mixed = reports(); // the loader found both sources and handed the names preflight its message
  assert.throws(() => preflightNames({ OP_VAULT_BOOTSTRAP: "ops", PF_CONFIG_ERROR: "OP_VAULT_BOOTSTRAP is set (1Password), but CLOUDFLARE_API_TOKEN is also set", ...env }, mixed.report), /OP_VAULT_BOOTSTRAP/);
  assert.match(mixed.r[0], /also set/);
});

test("preflight names: fails with a report naming each absent name and its settings link", () => {
  const { r, report } = reports();
  assert.throws(() => preflightNames({ GITHUB_REPOSITORY: "me/repo" }, report), /CLOUDFLARE_API_TOKEN, CLOUDFLARE_HOSTNAME, CLOUDFLARE_ACCESS_ALLOWED_EMAILS/);
  assert.match(r[0], /github\.com\/me\/repo\/settings\/secrets\/actions\/new/);
  assert.match(r[0], /❌ missing/);
  const ok = reports();
  preflightNames(env, ok.report); // no source set: env is the default
  assert.match(ok.r[0], /✅ set/);
});

test("preflight token: passes, or names each permission the token lacks", async () => {
  const good = reports();
  await preflightToken(env, { fetchFn: fetcher(), report: good.report });
  assert.match(good.r[0], /Zero Trust team exists/);
  assert.match(good.r[0], /D1: Edit/);
  assert.match(good.r[0], /Access: Service Tokens: Edit/);
  assert.match(good.r[0], /grants the Workflows API/);
  const bad = reports();
  await assert.rejects(preflightToken(env, { fetchFn: fetcher({ fail: ["/workers/routes", "/r2/buckets", "/d1/database", "/access/service_tokens"] }), report: bad.report }), /4 problems/);
  assert.match(bad.r[0], /Workers Routes: Edit/); assert.match(bad.r[0], /R2 Storage: Edit/);
  assert.match(bad.r[0], /D1: Edit/); assert.match(bad.r[0], /Access: Service Tokens: Edit/);
  const none = reports();
  await assert.rejects(preflightToken(env, { fetchFn: fetcher({ zone: "other.net" }), report: none.report }), DeployError);
  assert.match(none.r[0], /No Cloudflare zone/);
});

test("preflight token: a stray DNS record is a warning, a Worker-owned hostname is fine", async () => {
  const a = reports();
  await preflightToken(env, { fetchFn: fetcher({ dns: [{ type: "A" }] }), report: a.report });
  assert.match(a.r[0], /⚠️ A DNS record already exists/);
  const b = reports();
  await preflightToken(env, { fetchFn: fetcher({ domains: [{ service: "ai-job-search-dashboard" }], dns: [{ type: "AAAA" }] }), report: b.report });
  assert.match(b.r[0], /already attached to Worker "ai-job-search-dashboard"/); assert.doesNotMatch(b.r[0], /⚠️/);
});

test("preflight: runs the names step then the token step in one call", async () => {
  const { r, report } = reports();
  await preflight(env, { fetchFn: fetcher(), report });
  assert.equal(r.length, 2);
  assert.match(r[0], /Preflight: settings/);
  assert.match(r[1], /Zero Trust team exists/);
});

test("preflight: a names failure stops before any Cloudflare call", async () => {
  const { r, report } = reports();
  let called = false;
  await assert.rejects(preflight({}, { fetchFn: async () => { called = true; throw new Error("must not be called"); }, report }), /Not configured/);
  assert.equal(called, false);
  assert.equal(r.length, 1);
  assert.match(r[0], /not configured/);
});

test("preflight: a token failure still reports after the names step passed", async () => {
  const { r, report } = reports();
  await assert.rejects(preflight(env, { fetchFn: fetcher({ zone: "other.net" }), report }), /Token check failed/);
  assert.equal(r.length, 2);
  assert.match(r[0], /Preflight: settings/);
  assert.match(r[1], /No Cloudflare zone/);
});

test("dry run creates nothing: no state bucket, local state, no lock, and the report hides the hostname and emails", async () => {
  const h = harness(); const { r, report } = reports();
  await run(base(h, { dryRun: true, report, fetchFn: fetcher({ bucket: false }) }));
  assert.ok(!h.cmds.some((c) => /bucket create| apply |wrangler deploy(?! --dry-run)/.test(c.line)));
  const t = tofuCmds(h);
  assert.ok(t[0].line.includes("-backend=false"));
  assert.ok(!t.some((c) => c.line.includes(" state ")));
  assert.ok(t.find((c) => c.line.includes(" plan ")).line.includes("-lock=false"));
  assert.match(r[0], /first deploy/); assert.match(r[0], /Plan for \*\*\* allowing \*\*\*/); assert.doesNotMatch(r[0], /example\.com/);
});

test("apply refuses a plan that deletes anything unless explicitly allowed", async () => {
  const h = harness({ destroys: ["cloudflare_workers_script.dashboard"] });
  await assert.rejects(run(base(h, { apply: true })), /Refusing to apply/);
  assert.ok(!h.cmds.some((c) => / apply /.test(c.line)));
  await run(base(h, { apply: true, env: { ...env, TOFU_ALLOW_DESTROY: "1" } }));
  assert.deepEqual(planDestroys('{"resource_changes":[{"address":"a","change":{"actions":["no-op"]}}]}'), []);
});

test("redact removes hostname and emails", () => {
  assert.equal(redact(`${HOST} ${EMAIL} ok`, { host: HOST, emails: [EMAIL] }), "*** *** ok");
});

test("makeApi: POST sends the method, JSON content type and serialized body; failures name POST", async () => {
  let seen;
  const api = makeApi(env, async (url, init) => {
    seen = { url, init };
    return new Response(JSON.stringify({ success: true, result: { ok: true } }), { status: 200 });
  });
  assert.deepEqual(await api("/accounts/acct/d1/database", { method: "POST", body: { name: "x" } }), { ok: true });
  assert.equal(seen.url, "https://api.cloudflare.com/client/v4/accounts/acct/d1/database");
  assert.equal(seen.init.method, "POST");
  assert.equal(seen.init.headers["Content-Type"], "application/json");
  assert.equal(seen.init.body, JSON.stringify({ name: "x" }));
  assert.equal(seen.init.headers.Authorization, `Bearer ${env.CLOUDFLARE_API_TOKEN}`);

  await assert.rejects(
    makeApi(env, async () => new Response(JSON.stringify({ success: false, errors: [{ message: "nope" }] }), { status: 400 }))("/x", { method: "POST", body: {} }),
    /Cloudflare API POST \/x failed: nope/);
});

test("secretExtras: only named secrets of length >= 6 are redaction candidates", () => {
  assert.deepEqual(secretExtras({
    CLOUDFLARE_API_TOKEN: "tok",
    CLOUDFLARE_D1_EXPORT_TOKEN_PRD: "export-prd-fake",
    CLOUDFLARE_D1_EXPORT_TOKEN_STG: "export-stg-fake",
    TF_ENCRYPTION: "tf-encryption-fake",
    UNRELATED: "unrelated-value",
  }), ["export-prd-fake", "export-stg-fake", "tf-encryption-fake"]);
});

test("redact removes account, zone, team, vault, hostnames and emails (longest-first)", () => {
  const c = { host: HOST, hostname: HOST, hostStg: STG_HOST, hostnameStg: STG_HOST, hostnames: [HOST, STG_HOST, "stage.example.com"],
    emails: [EMAIL, "you@example.com"], zoneName: ZONE, zoneId: ZONE_ID, account: "acct", teamName: "team", teamDomain: TEAM_DOMAIN,
    vaultBootstrap: VAULT_BOOT, vaultApp: VAULT_APP };
  const values = [HOST, STG_HOST, "stage.example.com", EMAIL, "you@example.com", ZONE, ZONE_ID, "acct", TEAM_DOMAIN, "team", VAULT_BOOT, VAULT_APP];
  const out = redact(values.join(" "), c);
  for (const v of values) assert.ok(!out.includes(v), `redact left ${v} in: ${out}`);
  assert.equal(out, values.map(() => "***").join(" "), "longest-first: no partial residue such as ***.cloudflareaccess.com or ***.com");
});

test("defaultExec captureResult returns {stdout, stderr, status} without throwing; legacy shapes preserved", () => {
  const ok = defaultExec(process.execPath, ["-e", "process.stdout.write('hi');process.stderr.write('warn')"], { captureResult: true });
  assert.deepEqual(ok, { stdout: "hi", stderr: "warn", status: 0 });
  const bad = defaultExec(process.execPath, ["-e", "process.stdout.write('out');process.exit(3)"], { captureResult: true });
  assert.equal(bad.status, 3);
  assert.equal(bad.stdout, "out");
  assert.equal(defaultExec(process.execPath, ["-e", "process.stdout.write('x')"], { capture: true }), "x");
  assert.throws(() => defaultExec(process.execPath, ["-e", "process.exit(2)"], { capture: true, captureStderr: true }), (e) => e.status === 2);
});

// --- CI leak redaction: captured tofu/wrangler output, preflight failures, infra sensitivity ---

test("run(): tofu and wrangler output is captured and redacted in logs and report (plan)", async () => {
  const runSensitives = [HOST, STG_HOST, EMAIL, "you@example.com", ZONE, "zone-id", "acct", TEAM_DOMAIN, VAULT_BOOT, VAULT_APP];
  const noise = `noise ${runSensitives.join(" ")}`;
  const h = harness();
  const cmds = [];
  const exec = (cmd, args, opts = {}) => {
    cmds.push({ cmd, args: [...args], opts });
    if (args.includes("state")) return "";
    if (args.includes("show") && args.includes("-json")) return JSON.stringify({ resource_changes: [] });
    if (args.includes("show")) return { stdout: `Plan ${noise}`, stderr: "", status: 0 };
    if (args.includes("plan")) return { stdout: noise, stderr: noise, status: 0 };
    return noise;
  };
  const logs = []; const { r, report } = reports();
  await run(base(h, { exec, log: (m) => logs.push(String(m)), report, env: { ...env, OP_VAULT_BOOTSTRAP: VAULT_BOOT, OP_VAULT_APP: VAULT_APP } }));
  const joined = `${logs.join("\n")}\n${r.join("\n")}`;
  for (const v of runSensitives) assert.ok(!joined.includes(v), `leaked ${v} into log/report`);
  assert.ok(logs.some((m) => m.includes("noise ***")), "captured tofu/wrangler output is logged, redacted");
  const relevant = cmds.filter((c) => c.cmd === "tofu" || c.cmd === "npx");
  assert.ok(relevant.length > 0);
  for (const c of relevant) {
    assert.equal(c.opts.capture, true, `${c.cmd} ${c.args.join(" ")} must capture stdout`);
    assert.equal(c.opts.captureStderr, true, `${c.cmd} ${c.args.join(" ")} must capture stderr`);
    assert.notEqual(c.opts.stdio, "inherit");
  }
});

test("run(): every tofu and npx call is captured (never inherit), including bootstrap", async () => {
  const h = harness();
  await run(base(h, { fetchFn: fetcher({ bucket: false }) }));
  const relevant = h.cmds.filter((c) => c.cmd === "tofu" || c.cmd === "npx");
  assert.ok(relevant.length >= 8, relevant.map((c) => c.line).join("\n"));
  assert.ok(relevant.some((c) => posix(c.line).includes("/infra/bootstrap")), "bootstrap calls are captured too");
  assert.ok(relevant.some((c) => c.cmd === "npx"), "wrangler call is captured");
  for (const c of relevant) {
    assert.equal(c.opts.capture, true, c.line);
    assert.equal(c.opts.captureStderr, true, c.line);
    assert.equal(c.opts.stdio, undefined, c.line);
  }
});

test("run(): tofu apply failures are redacted in the thrown DeployError (thrown and returned-status exec styles)", async () => {
  const runSensitives = [HOST, STG_HOST, EMAIL, "you@example.com", ZONE, "zone-id", "acct", TEAM_DOMAIN, VAULT_BOOT, VAULT_APP];
  const noise = runSensitives.join(" ");
  for (const mode of ["throw", "status"]) {
    const h = harness();
    const logs = [];
    const exec = (cmd, args, opts = {}) => {
      h.cmds.push({ line: [cmd, ...args].join(" "), cmd, args: [...args], env: opts.env, opts });
      if (args.includes("show") && args.includes("-json")) return JSON.stringify({ resource_changes: [] });
      if (args.includes("state")) return "";
      if (cmd === "tofu" && args.includes("apply")) {
        if (mode === "throw") { const e = new DeployError(`tofu apply failed ${noise}`); e.stderr = `stderr ${noise}`; e.stdout = `stdout ${noise}`; e.status = 1; throw e; }
        return { stdout: `stdout ${noise}`, stderr: `stderr ${noise}`, status: 1 };
      }
      return "";
    };
    await assert.rejects(
      run(base(h, { apply: true, exec, log: (m) => logs.push(String(m)), env: { ...env, OP_VAULT_BOOTSTRAP: VAULT_BOOT, OP_VAULT_APP: VAULT_APP } })),
      (e) => {
        for (const v of runSensitives) {
          assert.ok(!String(e.message).includes(v), `${mode}: message leaked ${v}`);
          assert.ok(!String(e.stderr || "").includes(v), `${mode}: stderr leaked ${v}`);
          assert.ok(!String(e.stdout || "").includes(v), `${mode}: stdout leaked ${v}`);
        }
        assert.equal(e.status, 1);
        return true;
      });
    for (const v of runSensitives) assert.ok(!logs.join("\n").includes(v), `${mode}: log leaked ${v}`);
  }
});

test("preflightToken(): failures redact hostname, zone and account in report, log and thrown error", async () => {
  const sensitives = [HOST, STG_HOST, EMAIL, "you@example.com", ZONE, "zone-id", "acct", VAULT_BOOT];
  const withLog = async (fn) => {
    const original = console.log; const logs = [];
    console.log = (m) => logs.push(String(m));
    try { await fn(); } finally { console.log = original; }
    return logs;
  };
  // Probe failures: the Cloudflare error paths carry the account id and zone id.
  const a = reports(); let errA;
  const logsA = await withLog(async () => {
    errA = await preflightToken({ ...env, OP_VAULT_BOOTSTRAP: VAULT_BOOT }, { fetchFn: fetcher({ fail: ["/workers/routes", "/d1/database"] }), report: a.report }).catch((e) => e);
  });
  assert.ok(errA instanceof DeployError);
  const joinedA = `${a.r.join("\n")}\n${logsA.join("\n")}\n${errA.message}`;
  for (const v of sensitives) assert.ok(!joinedA.includes(v), `probe failure leaked ${v}`);
  assert.match(a.r[0], /Workers Routes: Edit/);
  // No zone for the hostname: the underlying error names the hostname.
  const b = reports(); let errB;
  const logsB = await withLog(async () => {
    errB = await preflightToken({ ...env, OP_VAULT_BOOTSTRAP: VAULT_BOOT }, { fetchFn: fetcher({ zone: "other.net" }), report: b.report }).catch((e) => e);
  });
  assert.ok(errB instanceof DeployError);
  const joinedB = `${b.r.join("\n")}\n${logsB.join("\n")}\n${errB.message}`;
  for (const v of sensitives) assert.ok(!joinedB.includes(v), `zone failure leaked ${v}`);
  assert.match(b.r[0], /No Cloudflare zone/);
});

test("deploy.mjs itself emits no ::add-mask:: (masking belongs outside op run)", () => {
  const src = readFileSync(new URL("../deploy/deploy.mjs", import.meta.url), "utf8");
  assert.doesNotMatch(src, /::add-mask::/);
});

test("infra: sensitive variables, sensitive outputs, sensitive Worker content, bootstrap account_id", () => {
  const mainTf = readFileSync(new URL("../infra/main.tf", import.meta.url), "utf8");
  const bootTf = readFileSync(new URL("../infra/bootstrap/main.tf", import.meta.url), "utf8");
  const block = (src, kind, name) => {
    const m = src.match(new RegExp(`${kind} "${name}" \\{([^}]*)\\}`));
    assert.ok(m, `${kind} "${name}" block exists`);
    return m[1];
  };
  for (const name of ["account_id", "hostname", "team_name", "team_domain", "allowed_emails", "zone_id"]) {
    assert.match(block(mainTf, "variable", name), /sensitive\s*=\s*true/, `variable "${name}" is sensitive`);
  }
  for (const name of ["team_domain", "access_aud", "d1_database_id", "service_token_client_id"]) {
    assert.match(block(mainTf, "output", name), /sensitive\s*=\s*true/, `output "${name}" is sensitive`);
  }
  assert.match(mainTf, /content\s*=\s*sensitive\(/, "Worker content is sensitive(...)");
  assert.match(block(bootTf, "variable", "account_id"), /sensitive\s*=\s*true/, "bootstrap account_id is sensitive");
});

test("with-settings masks the vault name in CI before settings output; the action masks OP_VAULT", () => {
  const ws = readFileSync(new URL("../deploy/with-settings.mjs", import.meta.url), "utf8");
  assert.match(ws, /GITHUB_ACTIONS/);
  assert.match(ws, /::add-mask::\$\{vaultName\}/);
  assert.match(ws, /split\(vaultName\)\.join\("\*\*\*"\)/, "the CI settings source hides the vault name");
  assert.ok(ws.indexOf("::add-mask::") < ws.indexOf("settings: ${displaySource}"), "the mask is emitted before the settings: line");
  const actionYml = readFileSync(new URL("../../.github/actions/dashboard/action.yml", import.meta.url), "utf8");
  assert.match(actionYml, /OP_VAULT:\s*\$\{\{\s*inputs\.op-vault\s*\}\}/);
  assert.ok(actionYml.includes('"$OP_VAULT"'), "the mask step masks OP_VAULT");
});

// --- local settings loader (deploy/with-settings.mjs) ---
import { parseDotenv, resolveSettings } from "../deploy/with-settings.mjs";

test("parseDotenv reads KEY=VALUE, quotes, export and comments, and executes nothing", () => {
  const out = parseDotenv(`# note\nCLOUDFLARE_API_TOKEN='abc'\nexport CLOUDFLARE_HOSTNAME=${HOST}\n\nX=\$(echo hi)\n  # CLOUDFLARE_ACCESS_ALLOWED_EMAILS=nope\n`);
  assert.deepEqual(out, { CLOUDFLARE_API_TOKEN: "abc", CLOUDFLARE_HOSTNAME: HOST, X: "$(echo hi)" });
});

test("resolveSettings: plain environment without OP_VAULT_BOOTSTRAP; environment wins over .env.local", () => {
  const r = resolveSettings({ CLOUDFLARE_HOSTNAME: "env.example.com" }, { CLOUDFLARE_HOSTNAME: "file.example.com", CLOUDFLARE_API_TOKEN: "t" }, { hasOp: false });
  assert.equal(r.error, undefined);
  assert.equal(r.viaOp, false);
  assert.equal(r.child.CLOUDFLARE_HOSTNAME, "env.example.com");
  assert.equal(r.child.CLOUDFLARE_API_TOKEN, "t");
  assert.match(r.source, /app\/\.env or app\/\.env\.local \(OP_VAULT_BOOTSTRAP not set\)/);
  assert.deepEqual(r.set.map(([, ok]) => ok), [true, true, false]);
});

test("resolveSettings: OP_VAULT_BOOTSTRAP runs op with the committed reference file; nothing else is loaded", () => {
  const r = resolveSettings({ OP_VAULT_BOOTSTRAP: "ops" }, {}, { hasOp: true });
  assert.equal(r.viaOp, true);
  assert.deepEqual(r.files, ["1password.env"]);
  assert.match(resolveSettings({ OP_VAULT_BOOTSTRAP: "ops" }, {}, { hasOp: false }).error, /mise install/);
  assert.equal(resolveSettings({}, { OP_VAULT_BOOTSTRAP: "from-file" }, { hasOp: true }).viaOp, true); // app/.env decides too
});

test("resolveSettings: both sources at once is an error naming each leftover, in env, .env or CI secrets", () => {
  const r = resolveSettings({ OP_VAULT_BOOTSTRAP: "ops", CLOUDFLARE_API_TOKEN: "old", CLOUDFLARE_HOSTNAME: "" }, { CLOUDFLARE_ACCESS_ALLOWED_EMAILS: "a@example.com" }, { hasOp: true });
  assert.match(r.error, /CLOUDFLARE_API_TOKEN, CLOUDFLARE_ACCESS_ALLOWED_EMAILS are also set/);
  assert.doesNotMatch(r.error, /CLOUDFLARE_HOSTNAME/); // an empty CI secret counts as unset
  assert.ok(r.child); // the names preflight can still run and report it
  for (const name of ["CLOUDFLARE_D1_EXPORT_TOKEN_PRD", "CLOUDFLARE_D1_EXPORT_TOKEN_STG"]) {
    const rr = resolveSettings({ OP_VAULT_BOOTSTRAP: "ops", [name]: "export-token-fake" }, {}, { hasOp: true });
    assert.match(rr.error, new RegExp(name), `${name} is refused alongside OP_VAULT_BOOTSTRAP`);
  }
  const both = resolveSettings({ OP_VAULT_BOOTSTRAP: "ops", CLOUDFLARE_D1_EXPORT_TOKEN_PRD: "prd-fake", CLOUDFLARE_D1_EXPORT_TOKEN_STG: "stg-fake" }, {}, { hasOp: true });
  assert.match(both.error, /CLOUDFLARE_D1_EXPORT_TOKEN_PRD, CLOUDFLARE_D1_EXPORT_TOKEN_STG are also set/);
});

// --- spike verification runner (scripts/spike_verify.mjs) ---
const TOKEN_ENV = { CF_ACCESS_CLIENT_ID: "client-id", CF_ACCESS_CLIENT_SECRET: "client-secret" };
const fakeJson = (status, body) => ({ status, ok: status >= 200 && status < 300, json: async () => body, text: async () => JSON.stringify(body) });

test("buildAuthHeaders: two headers by default, one JSON Authorization for remote harnesses, or none", () => {
  assert.deepEqual(buildAuthHeaders(TOKEN_ENV), { "CF-Access-Client-Id": "client-id", "CF-Access-Client-Secret": "client-secret" });
  const single = buildAuthHeaders(TOKEN_ENV, { singleHeader: true });
  assert.deepEqual(Object.keys(single), ["Authorization"]);
  assert.deepEqual(JSON.parse(single.Authorization), { "cf-access-client-id": "client-id", "cf-access-client-secret": "client-secret" });
  assert.deepEqual(buildAuthHeaders(TOKEN_ENV, { noAuthHeaders: true }), {});
});

test("buildAuthHeaders: names the missing variable and never echoes a secret", () => {
  assert.throws(() => buildAuthHeaders({ CF_ACCESS_CLIENT_ID: "client-id" }), (e) => e instanceof SpikeError && /CF_ACCESS_CLIENT_SECRET/.test(e.message) && !/client-id|client-secret/.test(e.message));
  assert.throws(() => buildAuthHeaders({}), /CF_ACCESS_CLIENT_ID, CF_ACCESS_CLIENT_SECRET/);
});

function raceFetcher({ head = 10, bothWin = false, failStatus = null } = {}) {
  let current = head;
  const fetchFn = async (url, init = {}) => {
    if ((init.method || "GET") === "GET") return fakeJson(200, { head_seq: current });
    if (failStatus) return fakeJson(failStatus, { error: "boom" });
    const body = JSON.parse(init.body);
    assert.ok(Array.isArray(body.rows) && body.rows.length === 1);
    assert.ok(Array.isArray(body.roles) && body.roles.length === 1, "S1 carries a roles projection in the same transaction");
    assert.equal(body.roles[0].id, body.rows[0].id);
    for (const f of ["status", "company", "role"]) assert.equal(typeof body.roles[0][f], "string");
    if (bothWin) { current += 1; return fakeJson(200, { head_seq: current }); }
    if (body.expect_head_seq === current) { current += 1; return fakeJson(200, { head_seq: current }); }
    return fakeJson(409, { error: "conflict", head_seq: current });
  };
  return { fetchFn, get head() { return current; } };
}

test("S1 passes a simulated 5-iteration race: one 2xx winner and one 409 per pair, exact head progression", async () => {
  const sim = raceFetcher({ head: 10 });
  const result = await runSpikeS1({ baseUrl: "https://dashboard.example.com", iterations: 5, fetchFn: sim.fetchFn });
  assert.deepEqual(result, { ok: true, initialHead: 10, finalHead: 15, iterations: 5 });
  assert.equal(sim.head, 15);
});

test("S1 fails on split-brain (both writers win)", async () => {
  await assert.rejects(runSpikeS1({ baseUrl: "https://dashboard.example.com", iterations: 1, fetchFn: raceFetcher({ bothWin: true }).fetchFn }), /race invariant/);
});

test("S1 fails on an unexpected 5xx", async () => {
  await assert.rejects(runSpikeS1({ baseUrl: "https://dashboard.example.com", iterations: 1, fetchFn: raceFetcher({ failStatus: 500 }).fetchFn }), /race invariant/);
});

test("S1 fails cleanly when /api/events is not deployed yet", async () => {
  await assert.rejects(runSpikeS1({ baseUrl: "https://dashboard.example.com", fetchFn: async () => fakeJson(404, {}) }), /PR 6 \/ Phase 4/);
});

test("S2 sends a valid 50-row POST /api/events batch against the current head_seq (configurable via --rows)", async () => {
  assert.equal(parseSpikeArgs(["--url", "https://dashboard.example.com", "--mode", "s2", "--rows", "25"]).rows, 25);
  assert.throws(() => parseSpikeArgs(["--url", "https://dashboard.example.com", "--mode", "s2", "--rows", "0"]), SpikeError);

  const makeS2Fetcher = (seen) => {
    let head = 7;
    return async (url, init = {}) => {
      const u = String(url);
      if ((init.method || "GET") === "GET" && u.includes("/api/events")) return fakeJson(200, { head_seq: head });
      if ((init.method || "GET") === "POST") {
        const body = JSON.parse(init.body);
        seen.push(body);
        assert.equal(body.expect_head_seq, head, "each write is against the current head");
        assert.ok(body.rows.length >= 1, "rows is never empty (that was an HTTP 400)");
        head += body.rows.length;
        return fakeJson(200, { ok: true, head_seq: head, inserted: body.rows.length });
      }
      return fakeJson(200, {});
    };
  };
  const seenDefault = [];
  const timed = [0, 5, 9, 20, 21, 22, 30, 33, 40];
  let tick = 0;
  const out = await runSpikeS2({ baseUrl: "https://dashboard.example.com", samples: 3, fetchFn: makeS2Fetcher(seenDefault), now: () => timed[Math.min(tick++, timed.length - 1)] });
  assert.equal(seenDefault.length, 3);
  for (const body of seenDefault) assert.equal(body.rows.length, 50);
  assert.equal(new Set(seenDefault.flatMap((b) => b.rows.map((r) => r.id))).size, 150, "synthetic ids are conflict-free across samples");
  const post = out.results.find((r) => r.name === "POST /api/events");
  assert.equal(post.status, 200);
  assert.equal(post.rows, 50);
  assert.ok(post.p50 !== null);

  const seenSmall = [];
  await runSpikeS2({ baseUrl: "https://dashboard.example.com", samples: 1, rows: 5, fetchFn: makeS2Fetcher(seenSmall) });
  assert.equal(seenSmall[0].rows.length, 5);
});

function recordsHarness({ listMode = "notfound", snapshot = [] } = {}) {
  const calls = [], logs = [], files = {}, removed = [], created = [];
  const exec = (cmd, args, opts = {}) => {
    calls.push({ line: [cmd, ...args].join(" "), input: opts.input, env: opts.env, args: [...args] });
    if (cmd === "tofu" && args.includes("output")) return JSON.stringify({ service_token_client_id: { value: "cid.access" }, service_token_client_secret: { value: "TOP-SECRET" } });
    if (cmd === "op" && args[0] === "item" && args[1] === "list") {
      if (listMode === "duplicate") { const e = new DeployError("op item list ... failed"); e.stderr = "More than one vault matches app-vault"; throw e; }
      if (listMode === "notfound") { const e = new DeployError("op item list ... failed"); e.stderr = "app-vault isn't a vault: vault not found"; throw e; }
      return JSON.stringify(snapshot);
    }
    if (cmd === "op" && args[0] === "item" && args[1] === "create") {
      const tp = args[args.indexOf("--template") + 1];
      created.push({ template: tp, item: JSON.parse(files[tp]) });
    }
    return "";
  };
  const baseFetch = fetcher();
  const fetchFn = async (url) => String(url).includes("/access/service_tokens")
    ? new Response(JSON.stringify({ success: true, result: [{ client_id: "cid.access", created_at: "2026-12-09T10:00:00Z", expires_at: "2027-12-09T10:00:00Z" }] }), { status: 200 })
    : baseFetch(url);
  return {
    calls, logs, files, removed, created, exec, fetchFn,
    writeFile: (p, t) => { files[p] = String(t); },
    removeFile: (p) => { removed.push(p); },
    log: (m) => logs.push(m),
  };
}

test("records-credentials: stores the service token as an API Credential in the app vault, never logging the secret", async () => {
  const h = recordsHarness({ listMode: "notfound" });
  const r = await storeRecordsCredentials({ env: { ...env, OP_VAULT_APP: "app-vault" }, exec: h.exec, fetchFn: h.fetchFn, log: h.log, writeFile: h.writeFile, removeFile: h.removeFile });
  assert.deepEqual(r, { vault: "app-vault", item: RECORDS_ITEM, expires: "2027-12-09" });
  assert.ok(h.calls.some((c) => c.line === "op vault create app-vault"), "creates a genuinely missing vault");
  assert.ok(!h.calls.some((c) => c.line.includes("vault get")), "existence comes from the item-list snapshot, not vault get");
  assert.ok(!h.calls.some((c) => c.line.includes("item delete")), "nothing to archive the first time");
  assert.equal(h.created.length, 1);
  assert.ok(h.calls.some((c) => c.line.startsWith("op item create --vault app-vault --template ")), "created from a --template file");
  assert.ok(!h.calls.some((c) => c.line.includes("item create") && c.args.at(-1) === "-"), "never stdin '-' (breaks on Windows)");
  assert.deepEqual(h.removed, [h.created[0].template], "the template file is deleted");
  const item = h.created[0].item;
  assert.equal(item.title, RECORDS_ITEM);
  assert.equal(item.category, "API_CREDENTIAL");
  assert.deepEqual(Object.fromEntries(item.fields.map((f) => [f.id, f.value])),
    { username: "cid.access", credential: "TOP-SECRET", hostname: HOST, validFrom: "2026-12-09", expires: "2027-12-09" });
  assert.ok(h.calls.every((c) => !c.line.includes("TOP-SECRET")), "the secret never goes on a command line");
  assert.ok(h.logs.every((m) => !m.includes("TOP-SECRET")), "the secret is never logged");
  assert.ok(h.calls.find((c) => c.line.startsWith("tofu") && c.line.includes("init")).line.includes(`-backend-config=bucket=${STATE_BUCKET}`));
});

test("records-credentials stg: uses the -stg item, the stg vault override and hostname; a duplicate vault fails fast", async () => {
  const h = recordsHarness({ listMode: "ok", snapshot: [{ title: "ai-job-search-records-stg", id: "1" }] });
  const r = await storeRecordsCredentials({ env: { ...env, OP_VAULT_APP: "app-vault-prd", OP_VAULT_APP_STG: "app-vault-stg" }, exec: h.exec, fetchFn: h.fetchFn, log: h.log, writeFile: h.writeFile, removeFile: h.removeFile, envName: "stg" });
  assert.equal(r.vault, "app-vault-stg");
  assert.equal(r.item, "ai-job-search-records-stg");
  assert.ok(!h.calls.some((c) => c.line.startsWith("op vault create")), "snapshot exit 0: no vault create");
  assert.ok(h.calls.some((c) => c.line.includes("item delete ai-job-search-records-stg")), "the older stg copy is archived");
  assert.ok(h.calls.some((c) => c.line.startsWith("op item create --vault app-vault-stg")), "written to the stg vault");
  assert.equal(h.created[0].item.title, "ai-job-search-records-stg");
  assert.equal(h.created[0].item.fields.find((f) => f.id === "hostname").value, "dashboard-stg.example.com");

  const dup = recordsHarness({ listMode: "duplicate" });
  await assert.rejects(storeRecordsCredentials({ env: { ...env, OP_VAULT_APP: "app-vault" }, exec: dup.exec, fetchFn: dup.fetchFn, log: dup.log, writeFile: dup.writeFile, removeFile: dup.removeFile }), /More than one vault matches/);
  assert.ok(!dup.calls.some((c) => c.line.startsWith("op vault create")));
  assert.equal(dup.created.length, 0);

  // getVaultSnapshot itself: exit-0 JSON parses, not-found is created once, duplicate throws.
  const okCalls = [];
  assert.deepEqual(getVaultSnapshot("v", { exec: (cmd, args) => { okCalls.push([cmd, ...args].join(" ")); return '[{"title":"a"}]'; } }), [{ title: "a" }]);
  assert.ok(!okCalls.some((l) => l.includes("vault create")));
});

test("remote tofu init includes -reconfigure for prd and stg in storeRecordsCredentials", async () => {
  for (const envName of ["prd", "stg"]) {
    const h = recordsHarness({ listMode: "ok", snapshot: [] });
    await storeRecordsCredentials({ env: { ...env, OP_VAULT_APP: "app-vault" }, exec: h.exec, fetchFn: h.fetchFn, log: h.log, writeFile: h.writeFile, removeFile: h.removeFile, envName });
    const initCall = h.calls.find((c) => c.line.startsWith("tofu") && c.line.includes(" init "));
    assert.ok(initCall, `${envName}: tofu init ran`);
    assert.ok(initCall.line.includes("-reconfigure"), `${envName}: init includes -reconfigure: ${initCall.line}`);
    assert.ok(initCall.line.includes(`-backend-config=bucket=${STATE_BUCKET}`), `${envName}: init keeps the state bucket`);
    if (envName === "stg") assert.ok(initCall.line.includes("-backend-config=key=ai-job-search/stg.tfstate"));
    else assert.ok(!initCall.line.includes("-backend-config=key="), "prd keeps the default state key");
  }
});

test("records-credentials: refuses to write consumer credentials into the deploy vault", async () => {
  await assert.rejects(storeRecordsCredentials({ env: { ...env, OP_VAULT_BOOTSTRAP: "same", OP_VAULT_APP: "same" }, exec: () => "", fetchFn: fetcher(), log: () => {} }), /must differ/);
  await assert.rejects(storeRecordsCredentials({ env: { ...env, OP_VAULT_APP: "ai-job-search-bootstrap" }, exec: () => "", fetchFn: fetcher(), log: () => {} }), /must differ/);
});

test("parseArgs: --records-credentials", () => {
  assert.equal(parseArgs(["--records-credentials"]).recordsCredentials, true);
  assert.equal(parseArgs([]).recordsCredentials, false);
});

// --- thin shell wrappers + mise tasks (scripts/setup.ps1, scripts/setup.sh, scripts/apply.mjs, mise.toml): structural, offline ---
// All bootstrap/apply logic lives in deploy/setup.mjs and scripts/apply.mjs
// (covered behaviourally in test/setup.test.mjs); these pin the thin shapes.
const setupPs1 = readFileSync(new URL("../scripts/setup.ps1", import.meta.url), "utf8");
const setupSh = readFileSync(new URL("../scripts/setup.sh", import.meta.url), "utf8");
const setupMjs = readFileSync(new URL("../deploy/setup.mjs", import.meta.url), "utf8");
const miseToml = readFileSync(new URL("../mise.toml", import.meta.url), "utf8");

test("setup.mjs: keeps the safety shapes that broke live once (snapshot, --template, token-only retry)", () => {
  assert.match(setupMjs, /getVaultSnapshot\(vault, \{ exec, createIfMissing: true \}\)/);
  assert.match(setupMjs, /getVaultSnapshot/);
  assert.match(setupMjs, /--template/);
  assert.match(setupMjs, /0o600/);
  assert.match(setupMjs, /BOOTSTRAP_TOKEN/);
  assert.match(setupMjs, /refs\.length > 1/);
});

test("setup.ps1: thin wrapper keeps every parameter and delegates to node deploy/setup.mjs", () => {
  for (const p of ["TargetVault", "Source", "Vault", "Hostname", "Emails", "Repo", "GuestLocal", "TokenItem", "KeepServiceAccount", "SkipPreflight", "DryRun", "BootstrapOnly"]) {
    assert.ok(setupPs1.includes(`$${p}`), `keeps -$p`);
  }
  assert.match(setupPs1, /mise trust/);
  assert.match(setupPs1, /mise install/);
  assert.match(setupPs1, /\$BootstrapOnly/);
  assert.match(setupPs1, /\$DryRun/);
  assert.match(setupPs1, /node deploy\/setup\.mjs/);
  assert.match(setupPs1, /op run --env-file \.env --/);
  assert.doesNotMatch(setupPs1, /--no-masking/, "outer wrapper keeps masking; only the inner getExistingValues op run disables it");
  assert.match(setupPs1, /-match 'op:\/\//);
  assert.match(setupPs1, /mise run settings/);
  assert.match(setupPs1, /mise run preflight/);
  assert.match(setupPs1, /\$SkipPreflight/);
  assert.ok(setupPs1.split("\n").length < 110, "stays a thin wrapper, not a second implementation");
  assert.doesNotMatch(setupPs1, /function Get-VaultSnapshot|function Invoke-OpCreate|op item get/);
});

test("setup.sh: thin bash wrapper delegating to node deploy/setup.mjs with all args", () => {
  assert.match(setupSh, /exec node deploy\/setup\.mjs "\$@"/);
  assert.ok(setupSh.split("\n").length < 15);
  assert.doesNotMatch(setupSh, /op vault|op item|gh secret/);
});

test("apply.mjs: refuses (exit 2, nothing executed) without usage_confirm_apply; confirmed runs plan-and-apply once", () => {
  assert.deepEqual(parseApplyArgs([]), { envName: "prd", planAndApply: true });
  assert.equal(parseApplyArgs(["--env", "stg"]).envName, "stg");
  assert.equal(parseApplyArgs(["--env=stg"]).envName, "stg");
  let executed = false;
  const errors = [];
  const refused = runApply({ argv: ["--env", "stg"], env: {}, exec: () => { executed = true; return { status: 0 }; }, errorLog: (m) => errors.push(m) });
  assert.equal(refused, 2);
  assert.equal(executed, false, "with-settings.mjs (and therefore op) is never reached");
  assert.match(errors[0], /--confirm-apply/);
  assert.match(errors[0], /plan-stg/);

  const seen = [];
  const ok = runApply({ argv: ["--env=stg"], env: { usage_confirm_apply: "true" }, exec: (cmd, args) => { seen.push([cmd, ...args].join(" ")); return { status: 0 }; }, errorLog: () => {} });
  assert.equal(ok, 0);
  assert.deepEqual(seen, ["node deploy/with-settings.mjs node deploy/deploy.mjs --plan-and-apply --env stg"]);
  const seenPrd = [];
  runApply({ argv: [], env: { usage_confirm_apply: "true" }, exec: (cmd, args) => { seenPrd.push([cmd, ...args].join(" ")); return { status: 3 }; } });
  assert.deepEqual(seenPrd, ["node deploy/with-settings.mjs node deploy/deploy.mjs --plan-and-apply"]);
});

test("mise.toml: setup/apply run the Node entrypoints directly on every OS", () => {
  const setupTask = miseToml.slice(miseToml.indexOf("[tasks.setup]"), miseToml.indexOf("[tasks.preflight-names]"));
  assert.match(setupTask, /run = "node deploy\/setup\.mjs"/);
  assert.doesNotMatch(setupTask, /run_windows/);
  assert.match(miseToml, /\[tasks\.apply\][\s\S]*?run = "node scripts\/apply\.mjs"/);
  assert.match(miseToml, /\[tasks\.apply-stg\][\s\S]*?run = "node scripts\/apply\.mjs --env stg"/);
  assert.doesNotMatch(miseToml, /bash scripts\/apply/);
});

test("mise.toml: preflight is one --preflight process; the separate steps stay", () => {
  const preflightTask = miseToml.slice(miseToml.indexOf("[tasks.preflight]"), miseToml.indexOf("[tasks.preflight-stg]"));
  assert.match(preflightTask, /run = "node deploy\/with-settings\.mjs node deploy\/deploy\.mjs --preflight"/);
  assert.doesNotMatch(preflightTask, /depends = \["preflight-names", "preflight-token"\]/);
  const preflightStgTask = miseToml.slice(miseToml.indexOf("[tasks.preflight-stg]"), miseToml.indexOf("[tasks.plan]"));
  assert.match(preflightStgTask, /run = "node deploy\/with-settings\.mjs node deploy\/deploy\.mjs --preflight --env stg"/);
  assert.doesNotMatch(preflightStgTask, /depends = \["preflight-names-stg", "preflight-token-stg"\]/);
  assert.match(miseToml, /\[tasks\.preflight-names\][\s\S]*?--preflight-names/);
  assert.match(miseToml, /\[tasks\.preflight-token\][\s\S]*?--preflight-token/);
});

// --- post-apply D1 migrations, transient smoke retries, stg spikes ---

/** A fake wrangler exec backed by the schema_migrations ledger, for the migrateD1 tests. */
function ledgerExec(calls, { applied = [], failOn = null } = {}) {
  const names = new Set(applied);
  const exec = (cmd, args, opts = {}) => {
    calls.push({ cmd, args: [...args], opts });
    const sql = args.includes("--command") ? args[args.indexOf("--command") + 1] : "";
    if (sql.startsWith("SELECT name")) {
      return JSON.stringify([{ results: [...names].map((name) => ({ name })), success: true }]);
    }
    const insert = sql.match(/^INSERT OR REPLACE INTO schema_migrations \(name, applied_at\) VALUES \('([^']+)'/);
    if (insert) names.add(insert[1]);
    if (failOn && args.includes(`migrations/${failOn}`)) throw new Error("wrangler d1 execute failed");
    return "";
  };
  return { exec, names };
}

const fileCalls = (calls) => calls.map((c) => c.args).filter((args) => args.includes("--file"));
const fileCall = (file) => ["wrangler", "d1", "execute", "job-search-data-stg", "--remote", "--yes", "--file", `migrations/${file}`];

test("migrateD1: applies sorted .sql files remotely through the ledger, captured and redacted; no-op when none/missing", async () => {
  const calls = []; const logs = [];
  const { exec, names } = ledgerExec(calls);
  const r = await migrateD1({ env, envName: "stg", exec, fetchFn: fetcher(), log: (m) => logs.push(String(m)),
    migrationsDir: "/fake/migrations", listDir: () => ["0002_second.sql", "notes.txt", "0001_initial.sql"] });
  assert.deepEqual(r.files, ["0001_initial.sql", "0002_second.sql"]);
  assert.deepEqual(r.applied, ["0001_initial.sql", "0002_second.sql"]);
  assert.deepEqual(fileCalls(calls), [fileCall("0001_initial.sql"), fileCall("0002_second.sql")]);
  assert.deepEqual([...names], ["0001_initial.sql", "0002_second.sql"], "each file is recorded after it runs");
  assert.ok(calls[0].args.at(-1).startsWith("CREATE TABLE IF NOT EXISTS schema_migrations"), "the ledger is created first");
  for (const c of calls) {
    assert.equal(c.cmd, "npx");
    assert.equal(c.opts.env.CLOUDFLARE_ACCOUNT_ID, "acct");
    assert.equal(c.opts.env.WRANGLER_SEND_METRICS, "false");
    assert.equal(c.opts.capture, true);
    assert.equal(c.opts.captureStderr, true);
    assert.ok(posix(c.opts.cwd).endsWith("/app"), "wrangler runs from app/");
  }
  const joined = logs.join("\n");
  for (const v of [HOST, STG_HOST, EMAIL, "acct"]) assert.ok(!joined.includes(v), `migrateD1 leaked ${v}`);

  // Reusing a context (as run() does) makes no zone/API lookup at all.
  const ctxCalls = [];
  const ctx = { ...checkEnv(env, "prd"), account: "acct" };
  await migrateD1({ env, envName: "prd", exec: (cmd, args, opts) => { ctxCalls.push([cmd, ...args].join(" ")); return ""; },
    fetchFn: async () => { throw new Error("must not be called"); }, log: () => {}, context: ctx, listDir: () => ["0001_initial.sql"] });
  assert.ok(ctxCalls.includes("npx wrangler d1 execute job-search-data-prd --remote --yes --file migrations/0001_initial.sql"));
  assert.ok(ctxCalls[0].includes("CREATE TABLE IF NOT EXISTS schema_migrations"), "the ledger is created before any file runs");

  for (const listDir of [() => [], () => { throw new Error("ENOENT"); }]) {
    const noopLogs = []; let ran = 0;
    const out = await migrateD1({ env, envName: "prd", exec: () => { ran += 1; return ""; }, fetchFn: fetcher(), log: (m) => noopLogs.push(String(m)), migrationsDir: "/fake/migrations", listDir });
    assert.deepEqual(out.files, []);
    assert.equal(ran, 0);
    assert.match(noopLogs.join("\n"), /no D1 migrations/);
  }
});

test("migrateD1: a second run skips recorded files but always re-runs 0001 (the bootstrap)", async () => {
  const calls = [];
  const { exec } = ledgerExec(calls, { applied: ["0001_initial.sql", "0002_second.sql"] });
  const r = await migrateD1({ env, envName: "stg", exec, fetchFn: fetcher(), log: () => {},
    migrationsDir: "/fake/migrations", listDir: () => ["0001_initial.sql", "0002_second.sql"] });
  assert.deepEqual(r.applied, ["0001_initial.sql"], "0001 is always safe to re-run; 0002 is skipped");
  assert.deepEqual(fileCalls(calls), [fileCall("0001_initial.sql")]);
});

test("migrateD1: a failed file is not recorded, so the next run retries it", async () => {
  const calls = [];
  const { exec, names } = ledgerExec(calls, { failOn: "0002_second.sql" });
  await assert.rejects(
    migrateD1({ env, envName: "stg", exec, fetchFn: fetcher(), log: () => {},
      migrationsDir: "/fake/migrations", listDir: () => ["0001_initial.sql", "0002_second.sql"] }),
    /wrangler d1 execute failed/,
  );
  assert.deepEqual([...names], ["0001_initial.sql"], "the failed file stays pending");
  assert.ok(!calls.some((c) => c.args.some((a) => a.includes("'0002_second.sql',"))), "no ledger row for the failure");
});

test("migrateD1 upgrades a database created before recorded_at, once, preserving rows and the seq high-water mark", async () => {
  const db = new DatabaseSync(":memory:");
  // 0001 is frozen: it is exactly the schema a database created before this change has.
  db.exec(readFileSync(new URL("../migrations/0001_initial.sql", import.meta.url), "utf8"));
  db.exec(`
    INSERT INTO events (date, id, type, company, role, created_at) VALUES
      ('2026-01-05', 'acme_sa', 'found', 'Acme', 'Security Architect', '2026-01-05T10:00:00Z'),
      ('2026-01-04', 'acme_sa', 'validated', '', '', '2026-01-06T10:00:00Z'),
      ('2025-12-30', 'beta_analyst', 'found', 'Beta', 'Analyst', '2025-12-30T09:00:00Z');
    DELETE FROM events WHERE seq = 3;
  `);
  const before = db.prepare("SELECT seq, date, id, type, company, role FROM events ORDER BY seq").all();
  const highWater = db.prepare("SELECT seq FROM sqlite_sequence WHERE name = 'events'").get().seq;
  assert.equal(highWater, 3, "the deleted row leaves a gap");

  const calls = [];
  const exec = (cmd, args) => {
    calls.push(args.join(" "));
    const sql = args.includes("--command") ? args[args.indexOf("--command") + 1] : null;
    if (sql !== null) {
      if (/^\s*select/i.test(sql)) return JSON.stringify([{ results: db.prepare(sql).all(), success: true }]);
      db.exec(sql);
      return "";
    }
    db.exec(readFileSync(new URL(`../${args[args.indexOf("--file") + 1]}`, import.meta.url), "utf8"));
    return "";
  };
  const ctx = { ...checkEnv(env, "prd"), account: "acct" };
  const opts = { env, exec, log: () => {}, context: ctx, migrationsDir: "migrations",
    listDir: () => readdirSync(new URL("../migrations/", import.meta.url)), now: () => "2026-12-18T00:00:00Z" };

  const first = await migrateD1(opts);
  assert.deepEqual(first.applied, ["0001_initial.sql", "0002_recorded_at.sql"]);
  assert.deepEqual(
    db.prepare("SELECT seq, date, id, type, company, role, recorded_at FROM events ORDER BY seq").all().map((r) => ({ ...r })),
    before.map((r) => ({ ...r, recorded_at: "" })),
    "rows and seq values are untouched, and recorded_at is empty (legacy)",
  );
  assert.equal(db.prepare("SELECT value FROM meta WHERE key = 'schema_version'").get().value, "2");
  assert.deepEqual(db.prepare("SELECT name FROM schema_migrations ORDER BY name").all().map((r) => r.name),
    ["0001_initial.sql", "0002_recorded_at.sql"]);
  db.exec(`INSERT INTO events (date, id, type, created_at) VALUES ('2026-01-07', 'acme_sa', 'drafted', '2026-01-07T10:00:00Z');`);
  assert.equal(db.prepare("SELECT MAX(seq) AS seq FROM events").get().seq, highWater + 1, "AUTOINCREMENT high-water mark survives");

  const second = await migrateD1(opts);
  assert.deepEqual(second.applied, ["0001_initial.sql"], "0002 runs once; 0001 re-runs as the bootstrap");
  assert.equal(calls.filter((line) => line.includes("migrations/0002_recorded_at.sql")).length, 1);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM events").get().n, 3);
});

test("run({apply:true}): D1 migrations run automatically after tofu apply and before the smoke test", async () => {
  for (const [envName, db] of [["prd", "job-search-data-prd"], ["stg", "job-search-data-stg"]]) {
    const h = harness(); const logs = [];
    const r = await run(base(h, { apply: true, envName, log: (m) => logs.push(String(m)), listDir: () => ["0001_initial.sql"], migrationsDir: "/fake/migrations", sleep: async () => {} }));
    assert.equal(r.applied, true);
    const lines = h.cmds.map((c) => c.line);
    const applyIdx = lines.findIndex((l) => / apply -input=false .*dashboard.*\.tfplan$/.test(l));
    const migIdx = lines.findIndex((l) => l.includes(`wrangler d1 execute ${db} --remote --yes --file migrations/0001_initial.sql`));
    assert.ok(applyIdx !== -1 && migIdx > applyIdx, `${envName}: migration after tofu apply: ${lines.join("\n")}`);
    const mig = h.cmds[migIdx];
    assert.equal(mig.env.CLOUDFLARE_ACCOUNT_ID, "acct");
    assert.equal(mig.opts.capture, true);
    assert.equal(mig.opts.captureStderr, true);
    assert.ok(!logs.join("\n").includes(HOST), "migration/smoke logs redact the hostname");
  }
});

test("smoke test retries transient fetch errors and 525/526/530, then succeeds on a blocked response", async () => {
  const h = harness(); const delays = []; const api = fetcher();
  let hostAttempts = 0;
  const fetchFn = async (url, init) => {
    const u = String(url);
    if (u.includes("api.cloudflare.com")) return api(url, init);
    hostAttempts += 1;
    if (hostAttempts === 1) throw new Error(`fetch failed (TLS) for https://${HOST}/`);
    if (hostAttempts === 2) return new Response("", { status: 526 });
    return new Response("", { status: 302, headers: { location: "https://team.cloudflareaccess.com/login" } });
  };
  const r = await run(base(h, { apply: true, fetchFn, listDir: () => [], smokeDelayMs: 7, sleep: async (ms) => { delays.push(ms); } }));
  assert.equal(r.applied, true);
  assert.equal(hostAttempts, 4, "one throw + one 526 retried for /, then a blocked /api/health");
  assert.deepEqual(delays, [7, 7]);
});

test("smoke test throws SECURITY immediately on an unblocked response (1 attempt, 0 retries)", async () => {
  const api = fetcher(); const delays = [];
  for (const status of [200, 404, 500]) {
    let hostAttempts = 0;
    const fetchFn = async (url, init) => {
      const u = String(url);
      if (u.includes("api.cloudflare.com")) return api(url, init);
      hostAttempts += 1;
      return new Response("", { status });
    };
    await assert.rejects(
      run(base(harness(), { apply: true, fetchFn, listDir: () => [], smokeDelayMs: 7, sleep: async (ms) => { delays.push(ms); } })),
      /SECURITY:/);
    assert.equal(hostAttempts, 1, `HTTP ${status} must not be retried`);
  }
  assert.deepEqual(delays, []);
});

test("fetchWithTransientRetry: returns the last transient response after exhausting retries", async () => {
  let calls = 0; const sleeps = [];
  const res = await fetchWithTransientRetry(async () => { calls += 1; return new Response("", { status: 530 }); }, "https://dashboard.example.com/",
    {}, { smokeRetries: 2, smokeDelayMs: 3, sleep: async (ms) => { sleeps.push(ms); } });
  assert.equal(res.status, 530);
  assert.equal(calls, 3, "first attempt plus two retries");
  assert.deepEqual(sleeps, [3, 3]);
});

test("redact strips c.extraSecrets (longest-first, deduped)", () => {
  const c = { host: HOST, emails: [EMAIL], extraSecrets: ["spike-client-secret-fake", "spike-client-id-fake", "spike-client-secret-fake"] };
  const out = redact(`id spike-client-id-fake secret spike-client-secret-fake host ${HOST} ${EMAIL}`, c);
  assert.equal(out, "id *** secret *** host *** ***");
});

const SPIKE_CLIENT_ID = "spike-client-id-fake-123";
const SPIKE_CLIENT_SECRET = "spike-client-secret-fake-456";
const SPIKE_ACCESS_AUD = "access-aud-fake-789";
const SPIKE_D1_ID = "d1-database-id-fake-000";

function spikesHarness({ outputs = { service_token_client_id: { value: SPIKE_CLIENT_ID }, service_token_client_secret: { value: SPIKE_CLIENT_SECRET } }, healthPlan = null } = {}) {
  const calls = []; const logs = []; const summaries = []; const health = [];
  const exec = (cmd, args, opts = {}) => {
    calls.push({ cmd, args: [...args], opts, line: [cmd, ...args].join(" ") });
    if (cmd === "tofu" && args.includes("output")) return JSON.stringify(outputs);
    if (cmd === process.execPath) return `spike wrote ${SPIKE_CLIENT_ID} ${SPIKE_CLIENT_SECRET} to https://${STG_HOST} for ${EMAIL}`;
    return "";
  };
  const api = fetcher();
  let healthCalls = 0;
  const fetchFn = async (url, init = {}) => {
    const u = String(url);
    if (u.includes("api.cloudflare.com")) return api(url, init);
    health.push({ url: u, init });
    healthCalls += 1;
    if (healthPlan) return healthPlan(healthCalls);
    if (healthCalls === 1) return new Response("", { status: 530 });
    return new Response(JSON.stringify({ ok: true, schema_version: 1 }), { status: 200, headers: { "content-type": "application/json" } });
  };
  return {
    calls, logs, summaries, health, exec, fetchFn,
    log: (m) => logs.push(String(m)),
    report: (md, opts) => summaries.push({ md: String(md), opts }),
    sleep: async () => {},
  };
}

test("runSpikes rejects prd before any exec or fetch", async () => {
  let ran = 0;
  await assert.rejects(
    runSpikes({ env, envName: "prd", exec: () => { ran += 1; return ""; }, fetchFn: async () => { ran += 1; }, log: () => {}, report: () => {} }),
    (e) => e instanceof DeployError && e.message === "Refusing to run spikes on prd: spikes write synthetic events and are allowed on stg only.");
  assert.equal(ran, 0);
});

test("runSpikes on stg: token from tofu output, authenticated health check, S2/S1/S4 in order, fully redacted", async () => {
  const h = spikesHarness();
  const r = await runSpikes({ env, envName: "stg", exec: h.exec, fetchFn: h.fetchFn, log: h.log, report: h.report, sleep: h.sleep, smokeDelayMs: 5 });
  assert.equal(r.ok, true);
  assert.deepEqual(r.spikes, ["S2", "S1", "S4"]);

  const tofuInit = h.calls.find((c) => c.cmd === "tofu" && c.args.includes("init"));
  assert.ok(tofuInit.line.includes("-input=false -reconfigure"), tofuInit.line);
  assert.ok(tofuInit.line.includes(`-backend-config=bucket=${STATE_BUCKET}`), tofuInit.line);
  assert.ok(tofuInit.line.includes("-backend-config=key=ai-job-search/stg.tfstate"), tofuInit.line);
  assert.ok(h.calls.some((c) => c.cmd === "tofu" && c.args.includes("output") && c.args.includes("-json")), "reads tofu output -json");

  assert.equal(h.health.length, 2, "530 health response retried once, then 200");
  assert.equal(h.health[0].url, `https://${STG_HOST}/api/health`);
  assert.equal(h.health[1].init.headers["CF-Access-Client-Id"], SPIKE_CLIENT_ID);
  assert.equal(h.health[1].init.headers["CF-Access-Client-Secret"], SPIKE_CLIENT_SECRET);

  const spikeCalls = h.calls.filter((c) => c.cmd === process.execPath);
  assert.deepEqual(spikeCalls.map((c) => c.args), [
    ["scripts/spike_verify.mjs", "--url", `https://${STG_HOST}`, "--mode", "s2", "--iterations", "20", "--rows", "50"],
    ["scripts/spike_verify.mjs", "--url", `https://${STG_HOST}`, "--mode", "s1", "--iterations", "100"],
    ["scripts/spike_verify.mjs", "--url", `https://${STG_HOST}`, "--mode", "s1", "--iterations", "5", "--single-header"],
  ]);
  for (const c of spikeCalls) {
    assert.equal(c.opts.env.CF_ACCESS_CLIENT_ID, SPIKE_CLIENT_ID);
    assert.equal(c.opts.env.CF_ACCESS_CLIENT_SECRET, SPIKE_CLIENT_SECRET);
    assert.equal(c.opts.capture, true);
    assert.equal(c.opts.captureStderr, true);
    assert.ok(posix(c.opts.cwd).endsWith("/app"));
  }

  assert.equal(h.summaries.length, 1);
  assert.deepEqual(h.summaries[0].opts, { comment: false });
  assert.match(h.summaries[0].md, /### Staging spikes \(S1 \/ S2 \/ S4\)/);
  const joined = `${h.logs.join("\n")}\n${h.summaries.map((s) => s.md).join("\n")}\n${JSON.stringify(r)}`;
  for (const v of [SPIKE_CLIENT_ID, SPIKE_CLIENT_SECRET, STG_HOST, HOST, EMAIL, "acct"]) {
    assert.ok(!joined.includes(v), `runSpikes leaked ${v}`);
  }
});

test("runSpikes: missing service token in tofu output fails clearly and runs no spikes", async () => {
  const h = spikesHarness({ outputs: {} });
  await assert.rejects(
    runSpikes({ env, envName: "stg", exec: h.exec, fetchFn: h.fetchFn, log: h.log, report: h.report, sleep: h.sleep }),
    /service token/i);
  assert.ok(!h.calls.some((c) => c.cmd === process.execPath), "no spike child processes ran");
  assert.equal(h.health.length, 0);
});

test("runSpikes: two-header and single-header both 403 -> redacted DeployError, no spikes", async () => {
  const outputs = {
    service_token_client_id: { value: SPIKE_CLIENT_ID },
    service_token_client_secret: { value: SPIKE_CLIENT_SECRET },
    access_aud: { value: SPIKE_ACCESS_AUD },
    d1_database_id: { value: SPIKE_D1_ID },
  };
  const body = `blocked id=${SPIKE_CLIENT_ID} secret=${SPIKE_CLIENT_SECRET} host=${STG_HOST} aud=${SPIKE_ACCESS_AUD} d1=${SPIKE_D1_ID}\n  extra   whitespace`;
  const h = spikesHarness({
    outputs,
    healthPlan: () => new Response(body, { status: 403, headers: { "cf-mitigated": "challenge", "content-type": "text/plain; charset=utf-8", server: "cloudflare", location: `https://${STG_HOST}/login` } }),
  });
  let caught;
  await assert.rejects(
    runSpikes({ env, envName: "stg", exec: h.exec, fetchFn: h.fetchFn, log: h.log, report: h.report, sleep: h.sleep, smokeDelayMs: 5 }),
    (e) => { caught = e; return e instanceof DeployError; });
  assert.ok(caught.message.includes("cf-mitigated=challenge"), caught.message);
  assert.ok(caught.message.includes("***"), `redacted body in: ${caught.message}`);
  assert.ok(caught.message.includes("two-header:"), caught.message);
  assert.ok(caught.message.includes("single-header:"), caught.message);
  for (const v of [SPIKE_CLIENT_ID, SPIKE_CLIENT_SECRET, STG_HOST, SPIKE_ACCESS_AUD, SPIKE_D1_ID]) {
    assert.ok(!caught.message.includes(v), `error leaked ${v}`);
    assert.ok(!h.logs.join("\n").includes(v), `logs leaked ${v}`);
  }
  assert.ok(!caught.message.includes("access_aud"), caught.message);
  assert.ok(!caught.message.includes("d1_database_id"), caught.message);
  assert.match(h.logs.join("\n"), /two-header \/api\/health failed: status=403 .*cf-mitigated=challenge/);
  assert.match(h.logs.join("\n"), /single-header \/api\/health failed: status=403/);
  assert.equal(h.health.length, 2);
  assert.equal(h.health[0].init.headers["CF-Access-Client-Id"], SPIKE_CLIENT_ID);
  assert.deepEqual(JSON.parse(h.health[1].init.headers.Authorization), { "cf-access-client-id": SPIKE_CLIENT_ID, "cf-access-client-secret": SPIKE_CLIENT_SECRET });
  assert.ok(!h.calls.some((c) => c.cmd === process.execPath), "no spike child processes ran");
});

test("runSpikes: two-header 403 then single-header Authorization 200 -> S2/S1/S4 all --single-header, mismatch noted", async () => {
  const outputs = {
    service_token_client_id: { value: SPIKE_CLIENT_ID },
    service_token_client_secret: { value: SPIKE_CLIENT_SECRET },
    access_aud: { value: SPIKE_ACCESS_AUD },
    d1_database_id: { value: SPIKE_D1_ID },
  };
  const h = spikesHarness({
    outputs,
    healthPlan: (n) => n === 1
      ? new Response(`challenge id=${SPIKE_CLIENT_ID} at https://${STG_HOST}`, { status: 403, headers: { "cf-mitigated": "challenge", "content-type": "text/plain; charset=utf-8" } })
      : new Response(JSON.stringify({ ok: true, schema_version: 1 }), { status: 200, headers: { "content-type": "application/json" } }),
  });
  const r = await runSpikes({ env, envName: "stg", exec: h.exec, fetchFn: h.fetchFn, log: h.log, report: h.report, sleep: h.sleep, smokeDelayMs: 5 });
  assert.equal(r.ok, true);
  assert.deepEqual(r.spikes, ["S2", "S1", "S4"]);
  const joinedLogs = h.logs.join("\n");
  assert.match(joinedLogs, /two-header \/api\/health failed: status=403 .*cf-mitigated=challenge/);
  assert.match(joinedLogs, /single-header Authorization JSON .*200/);
  assert.match(joinedLogs, /read_service_tokens_from_header = "Authorization"/);
  assert.equal(h.health.length, 2);
  assert.deepEqual(JSON.parse(h.health[1].init.headers.Authorization), { "cf-access-client-id": SPIKE_CLIENT_ID, "cf-access-client-secret": SPIKE_CLIENT_SECRET });
  const spikeCalls = h.calls.filter((c) => c.cmd === process.execPath);
  assert.deepEqual(spikeCalls.map((c) => c.args), [
    ["scripts/spike_verify.mjs", "--url", `https://${STG_HOST}`, "--mode", "s2", "--iterations", "20", "--rows", "50", "--single-header"],
    ["scripts/spike_verify.mjs", "--url", `https://${STG_HOST}`, "--mode", "s1", "--iterations", "100", "--single-header"],
    ["scripts/spike_verify.mjs", "--url", `https://${STG_HOST}`, "--mode", "s1", "--iterations", "5", "--single-header"],
  ]);
  assert.equal(h.summaries.length, 1);
  assert.match(h.summaries[0].md, /two-header mismatch/);
  assert.match(h.summaries[0].md, /single-header Authorization/);
  const joined = `${joinedLogs}\n${h.summaries.map((s) => s.md).join("\n")}\n${JSON.stringify(r)}`;
  for (const v of [SPIKE_CLIENT_ID, SPIKE_CLIENT_SECRET, STG_HOST, SPIKE_ACCESS_AUD, SPIKE_D1_ID]) {
    assert.ok(!joined.includes(v), `runSpikes leaked ${v}`);
  }
});

test("workflows: env/spikes inputs, stg guard, hostname-stg masking, spikes and migrate tasks", () => {
  const wf = readFileSync(new URL("../../.github/workflows/deploy-dashboard.yml", import.meta.url), "utf8");
  assert.match(wf, /env:\s*\n\s*description: "Target environment \(prd or stg\)\."/);
  assert.match(wf, /options: \[prd, stg\]/);
  assert.match(wf, /spikes:\s*\n\s*description: "stg only: run S1\/S2\/S4 verification spikes after apply and D1 migration\."/);
  assert.ok(wf.includes("github.event_name == 'workflow_dispatch' && inputs.env"), "env passed to the action");
  assert.ok(wf.includes("inputs.spikes && 'true'"), "spikes passed to the action");
  assert.ok(wf.includes("hostname-stg: ${{ vars.CLOUDFLARE_HOSTNAME_STG }}"));
  assert.ok(wf.includes("(github.event_name == 'workflow_dispatch' && inputs.env || 'prd')"), "concurrency groups by env");
  assert.ok(wf.includes("d1-export-token-prd: ${{ secrets.CLOUDFLARE_D1_EXPORT_TOKEN_PRD }}"), "prd export token secret passed to the action");
  assert.ok(wf.includes("d1-export-token-stg: ${{ secrets.CLOUDFLARE_D1_EXPORT_TOKEN_STG }}"), "stg export token secret passed to the action");

  const actionYml = readFileSync(new URL("../../.github/actions/dashboard/action.yml", import.meta.url), "utf8");
  assert.match(actionYml, /env:\s*\n\s*description: "Target environment: prd or stg\."/);
  assert.match(actionYml, /hostname-stg:/);
  assert.ok(actionYml.includes('[ "$SPIKES" = "true" ] && [ "$DEPLOY_ENV" != "stg" ]'), "spikes on non-stg fails fast");
  assert.ok(actionYml.indexOf("Validate env and spikes inputs") < actionYml.indexOf("Preflight: settings and Cloudflare token"), "validation runs before any Cloudflare step");
  assert.ok(!actionYml.includes("Preflight: Cloudflare token"), "the two preflight steps are combined into one");
  assert.ok(actionYml.includes("HOSTNAME_STG_: ${{ inputs.hostname-stg }}") && actionYml.includes('"$HOSTNAME_STG_"'), "stg hostname is masked");
  assert.equal((actionYml.match(/CLOUDFLARE_HOSTNAME_STG: \$\{\{ inputs\.hostname-stg \}\}/g) || []).length, 3, "hostname-stg threaded into preflight, plan/apply and spikes steps");

  const maskStep = actionYml.slice(actionYml.indexOf("Keep the hostname, emails and vault name out of the log"), actionYml.indexOf("Read pinned mise version"));
  assert.ok(actionYml.includes("d1-export-token-prd:") && actionYml.includes("d1-export-token-stg:"), "both D1 export token inputs are declared");
  assert.ok(maskStep.includes("D1_EXPORT_PRD_: ${{ inputs.d1-export-token-prd }}"), "prd export token reaches the mask step");
  assert.ok(maskStep.includes("D1_EXPORT_STG_: ${{ inputs.d1-export-token-stg }}"), "stg export token reaches the mask step");
  assert.ok(maskStep.includes('"$D1_EXPORT_PRD_"') && maskStep.includes('"$D1_EXPORT_STG_"'), "both export tokens are masked");
  assert.equal((actionYml.match(/CLOUDFLARE_D1_EXPORT_TOKEN_PRD: \$\{\{ inputs\.d1-export-token-prd \}\}/g) || []).length, 3, "prd export token threaded into all 3 Cloudflare steps");
  assert.equal((actionYml.match(/CLOUDFLARE_D1_EXPORT_TOKEN_STG: \$\{\{ inputs\.d1-export-token-stg \}\}/g) || []).length, 3, "stg export token threaded into all 3 Cloudflare steps");
  assert.ok(actionYml.includes("mise run preflight-stg") && actionYml.includes("mise run preflight;"), "combined preflight runs preflight-stg / preflight");
  assert.ok(!actionYml.includes("mise run preflight-names") && !actionYml.includes("mise run preflight-token"), "separate preflight tasks are not invoked by the action");
  assert.ok(actionYml.includes("mise run plan-stg") && actionYml.includes("mise run plan-save-stg") && actionYml.includes("mise run apply-stg --confirm-apply"));
  assert.ok(actionYml.includes("mise run plan\n") || actionYml.includes("mise run plan;"), "prd plan routing stays");
  const spikesStep = actionYml.slice(actionYml.indexOf("- name: Run stg spikes (S1/S2/S4)"));
  assert.match(spikesStep.replace(/\r\n/g, "\n"), /^- name: Run stg spikes \(S1\/S2\/S4\)\n {6}if: inputs\.cloud == 'true' && inputs\.env == 'stg' && inputs\.spikes == 'true'/, "spikes step gated to cloud+stg+spikes");
  assert.match(spikesStep, /run: mise run spikes-stg/);

  assert.match(miseToml, /\[tasks\.preflight-names-stg\][\s\S]*?--preflight-names --env stg/);
  assert.match(miseToml, /\[tasks\.preflight-token-stg\][\s\S]*?--preflight-token --env stg/);
  assert.match(miseToml, /\[tasks\.preflight-stg\][\s\S]*?--preflight --env stg/);
  assert.match(miseToml, /\[tasks\.migrate\][\s\S]*?--migrate"/);
  assert.match(miseToml, /\[tasks\.migrate-stg\][\s\S]*?--migrate --env stg/);
  assert.match(miseToml, /\[tasks\.spikes-stg\][\s\S]*?--spikes --env stg/);
});

test("workflows: narrowed triggers, draft/push gating, no site build, caches and SHA pinning", () => {
  const wf = readFileSync(new URL("../../.github/workflows/deploy-dashboard.yml", import.meta.url), "utf8").replace(/\r\n/g, "\n");
  const actionYml = readFileSync(new URL("../../.github/actions/dashboard/action.yml", import.meta.url), "utf8").replace(/\r\n/g, "\n");
  const expectedPaths = ['"app/**"', '".mise-version"', '".github/workflows/deploy-dashboard.yml"', '".github/actions/dashboard/**"'];
  const bannedPaths = ["tools/build_report.py", "tools/html_report.py", "tools/report_data.py", "tracker/**", "job_search_tracker.csv", "documents/applications/**/outcome.md", '"mise.toml"'];
  const pullRequestBlock = wf.slice(wf.indexOf("\n  pull_request:\n"), wf.indexOf("\n  push:\n"));
  const pushBlock = wf.slice(wf.indexOf("\n  push:\n"), wf.indexOf("\n  workflow_dispatch:\n"));
  for (const [name, block] of [["pull_request", pullRequestBlock], ["push", pushBlock]]) {
    assert.ok(block.length > 0, `${name} trigger block found`);
    const pathEntries = block.match(/^\s+- "/gm) || [];
    assert.equal(pathEntries.length, 4, `${name} paths contain only the 4 narrowed entries`);
    for (const expected of expectedPaths) assert.ok(block.includes(`- ${expected}`), `${name} paths include ${expected}`);
    for (const banned of bannedPaths) assert.ok(!block.includes(banned), `${name} paths exclude ${banned}`);
  }
  assert.ok(pullRequestBlock.includes("types: [opened, synchronize, reopened, ready_for_review]"), "non-draft PR types only");
  assert.ok(pushBlock.includes("branches: [master]"), "push stays on master");

  const dashboardIf = wf.slice(wf.indexOf("jobs:"), wf.indexOf("runs-on:"));
  assert.ok(dashboardIf.includes("github.event.pull_request.draft != true"), "draft PRs are skipped");
  assert.ok(dashboardIf.includes("(github.event_name == 'workflow_dispatch' && github.ref == format('refs/heads/{0}', github.event.repository.default_branch))"), "manual runs gated to default branch");
  assert.ok(dashboardIf.includes("(github.event_name == 'push' && github.ref == format('refs/heads/{0}', github.event.repository.default_branch) && vars.DEPLOY_AUTO_APPLY == 'true')"), "push gated to default branch and DEPLOY_AUTO_APPLY");

  assert.ok(!actionYml.includes("Build the site"), "no Build the site step");
  assert.ok(!actionYml.includes("tools/build_report.py"), "no tools/build_report.py invocation");
  assert.ok(actionYml.includes("data-dir:"), "deprecated data-dir input kept for caller compatibility");
  assert.ok(actionYml.includes("REPO_PRIVATE"), "REPO_PRIVATE guard kept");
  assert.ok(actionYml.includes('[ -n "$DATA_DIR" ] && [ "$REPO_PRIVATE" != "true" ]'), "non-private data-dir refused");
  assert.ok(actionYml.includes("data-dir is set but this repository is not private; refusing to read real records here"), "non-private refusal message kept");

  const cachePrepare = actionYml.indexOf("Prepare OpenTofu plugin cache");
  assert.ok(cachePrepare >= 0, "tofu plugin cache prepare step present");
  assert.ok(actionYml.includes("${{ runner.temp }}/tofu-plugin-cache"), "tofu plugin cache dir present");
  assert.ok(actionYml.includes('mkdir -p "$TOFU_PLUGIN_CACHE_DIR"'), "tofu plugin cache dir created");
  assert.ok(actionYml.includes('TF_PLUGIN_CACHE_DIR=$TOFU_PLUGIN_CACHE_DIR'), "TF_PLUGIN_CACHE_DIR written");
  assert.ok(actionYml.includes('>> "$GITHUB_ENV"'), "TF_PLUGIN_CACHE_DIR written to GITHUB_ENV");
  assert.ok(cachePrepare < actionYml.indexOf("Check (tofu fmt, tofu validate, unit tests)"), "cache prepared before Check");
  assert.ok(cachePrepare < actionYml.indexOf("Plan or apply"), "cache prepared before Plan or apply");
  assert.ok(actionYml.includes("jdx/mise-action@90f833d396d0cc3674b631d2d225e306476c303a # v5.2.10"), "mise-action pinned");
  assert.ok(cachePrepare > actionYml.indexOf("jdx/mise-action@"), "cache prepared after mise-action");

  const cacheUses = actionYml.match(/actions\/cache@55cc8345863c7cc4c66a329aec7e433d2d1c52a9 # v6\.1\.0/g) || [];
  assert.equal(cacheUses.length, 2, "both cache steps use pinned actions/cache v6.1.0");
  assert.ok(actionYml.includes("path: ${{ runner.temp }}/tofu-plugin-cache"), "tofu cache path");
  assert.ok(actionYml.includes("key: ${{ runner.os }}-tofu-plugins-${{ hashFiles('app/infra/**/.terraform.lock.hcl') }}"), "tofu cache keyed on lockfiles");
  assert.ok(actionYml.includes("path: ~/.npm"), "npm cache path");
  assert.ok(actionYml.includes("key: ${{ runner.os }}-npm-${{ hashFiles('app/package-lock.json') }}"), "npm cache keyed on package-lock");
  const npmCacheStep = actionYml.slice(actionYml.indexOf("- name: Cache npm"), actionYml.indexOf("- name: Check (tofu"));
  assert.ok(npmCacheStep.includes("if: inputs.cloud == 'true'"), "npm cache gated to cloud runs");

  for (const [name, text] of [["deploy-dashboard.yml", wf], ["action.yml", actionYml]]) {
    for (const match of text.matchAll(/uses:\s*(\S+)(?:\s+#\s*(v\S+))?/g)) {
      const [whole, target, version] = match;
      if (target.startsWith("./")) continue;
      assert.match(target, /@([0-9a-f]{40})$/, `${name}: ${target} is 40-char SHA pinned`);
      assert.ok(version, `${name}: ${target} carries a # v... comment (${whole})`);
    }
  }
  for (const line of wf.split("\n")) {
    if (!line.includes("uses: actions/checkout@")) continue;
    assert.ok(line.includes("actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7"), "pinned checkout");
  }
  assert.ok(wf.includes("persist-credentials: false"), "all checkout steps drop credentials");
  const checkoutBlocks = wf.split("uses: actions/checkout@").slice(1);
  for (const block of checkoutBlocks) assert.ok(block.split("\n").slice(0, 4).join("\n").includes("persist-credentials: false"), "checkout block sets persist-credentials: false");
});

test("bootstrap workflow: manual dispatch only, read-only, 1Password setup then preflight", () => {
  const wf = readFileSync(new URL("../../.github/workflows/bootstrap-dashboard.yml", import.meta.url), "utf8").replace(/\r\n/g, "\n");
  assert.match(wf, /^name: Bootstrap dashboard tokens$/m);
  const triggers = wf.slice(wf.indexOf("\non:\n"), wf.indexOf("\npermissions:\n"));
  assert.ok(triggers.includes("workflow_dispatch:"), "manual dispatch trigger present");
  assert.doesNotMatch(triggers, /^\s*push:/m, "no push trigger");
  assert.doesNotMatch(triggers, /^\s*pull_request:/m, "no pull request trigger");
  assert.match(wf, /\n {6}vault:\n/);
  assert.match(wf, /\n {6}hostname:\n/);
  const perms = wf.slice(wf.indexOf("\npermissions:\n") + 1, wf.indexOf("\nconcurrency:\n"));
  assert.equal(perms.trim(), "permissions:\n  contents: read", "top-level permissions are contents: read only");
  assert.ok(wf.includes("group: bootstrap-dashboard") && wf.includes("cancel-in-progress: false"), "bootstrap runs never overlap or cancel");
  assert.match(wf, /runs-on: ubuntu-26\.04/);
  assert.match(wf, /timeout-minutes: 15/);
  assert.ok(wf.includes("actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1"), "pinned checkout action");
  assert.ok(wf.includes("persist-credentials: false"), "checkout does not persist credentials");
  assert.ok(wf.includes("jdx/mise-action@90f833d396d0cc3674b631d2d225e306476c303a"), "pinned mise action");
  assert.ok(wf.includes("working_directory: ./app") && wf.includes("persist_github_token: false"));
  const miseStep = wf.slice(wf.indexOf("jdx/mise-action@"), wf.indexOf("- name: Keep the vault name out of the log"));
  assert.ok(miseStep.includes("MISE_IGNORED_CONFIG_PATHS: ${{ github.workspace }}/mise.local.toml"), "mise step ignores a developer's root mise.local.toml, as the composite action does");
  assert.ok(wf.includes("OP_VAULT: ${{ inputs.vault || vars.OP_VAULT_BOOTSTRAP }}") && wf.includes('"$OP_VAULT"'), "vault name is masked");
  assert.ok(wf.includes("OP_VAULT_BOOTSTRAP: ${{ inputs.vault || vars.OP_VAULT_BOOTSTRAP }}"), "vault comes from the input or the repository variable, not a literal");
  assert.ok(wf.includes("OP_SERVICE_ACCOUNT_TOKEN: ${{ secrets.OP_SERVICE_ACCOUNT_TOKEN }}"), "service account token comes from secrets, not a literal");
  assert.ok(wf.includes("GH_TOKEN: ${{ secrets.BOOTSTRAP_GITHUB_TOKEN || github.token }}"), "GH_TOKEN prefers the BOOTSTRAP_GITHUB_TOKEN PAT and falls back to the workflow token");
  assert.ok(wf.includes("BOOTSTRAP_HOSTNAME: ${{ inputs.hostname }}"));
  assert.ok(wf.includes('node deploy/setup.mjs --source "$BOOTSTRAP_SOURCE"'), "bootstrap runs setup.mjs with the source chosen for the run");
  assert.ok(wf.includes('--vault "$OP_VAULT_BOOTSTRAP"'));
  assert.ok(wf.includes("--keep-service-account"), "a re-run keeps the existing CI service account");
  assert.ok(wf.includes("--bootstrap-only"), "bootstrap-only skips GitHub variable/secret writes the read-only workflow token cannot make");
  assert.match(wf, /\n {6}source:\n/);
  assert.match(wf, /options: \[1password, env\]/);
  assert.match(wf, /\n {6}emails:\n/);
  assert.match(wf, /\n {6}keep_service_account:\n/);
  assert.match(wf, /\n {6}bootstrap_only:\n/);
  assert.equal((wf.match(/type: boolean/g) || []).length, 2, "keep_service_account and bootstrap_only are boolean inputs");
  assert.ok(wf.includes("BOOTSTRAP_SOURCE: ${{ inputs.source }}"));
  assert.ok(wf.includes("BOOTSTRAP_HOSTNAME: ${{ inputs.hostname }}"));
  assert.ok(wf.includes("BOOTSTRAP_EMAILS: ${{ inputs.emails }}"));
  assert.ok(wf.includes("KEEP_SERVICE_ACCOUNT: ${{ inputs.keep_service_account }}"));
  assert.ok(wf.includes("BOOTSTRAP_ONLY: ${{ inputs.bootstrap_only }}"));
  assert.ok(wf.includes("CLOUDFLARE_API_TOKEN: ${{ secrets.CLOUDFLARE_API_TOKEN }}"), "env-mode token comes from secrets, not a literal");
  const bootstrapStep = wf.slice(wf.indexOf("- name: Bootstrap"), wf.indexOf('- name: "Preflight: settings resolve"'));
  assert.ok(bootstrapStep.includes('args=(node deploy/setup.mjs --source "$BOOTSTRAP_SOURCE")'), "source is passed through the environment");
  assert.ok(bootstrapStep.includes('if [ "$BOOTSTRAP_SOURCE" = "1password" ]') && bootstrapStep.includes('args+=(--vault "$OP_VAULT_BOOTSTRAP")'), "--vault is added only in 1Password mode");
  assert.ok(bootstrapStep.includes('if [ -n "$BOOTSTRAP_HOSTNAME" ]') && bootstrapStep.includes('args+=(--hostname "$BOOTSTRAP_HOSTNAME")'), "--hostname is added only when supplied");
  assert.ok(bootstrapStep.includes('if [ -n "$BOOTSTRAP_EMAILS" ]') && bootstrapStep.includes('args+=(--emails "$BOOTSTRAP_EMAILS")'), "--emails is added only when supplied");
  assert.ok(bootstrapStep.includes('if [ "$KEEP_SERVICE_ACCOUNT" = "true" ]') && bootstrapStep.includes("args+=(--keep-service-account)"), "--keep-service-account is added only when true");
  assert.ok(bootstrapStep.includes('if [ "$BOOTSTRAP_ONLY" = "true" ]') && bootstrapStep.includes("args+=(--bootstrap-only)"), "--bootstrap-only is added only when true");
  const bootstrapScript = bootstrapStep.slice(bootstrapStep.indexOf("run: |"));
  assert.ok(!bootstrapScript.includes("${{"), "no expression interpolation inside the bootstrap script");
  assert.ok(wf.includes('args+=(--hostname "$BOOTSTRAP_HOSTNAME")'), "hostname is passed only when supplied");
  const setupLine = wf.split("\n").find((l) => l.includes("node deploy/setup.mjs"));
  assert.ok(setupLine && !setupLine.includes("${{"), "no expression interpolation inside the setup script");
  assert.ok(wf.includes("working-directory: app"), "bootstrap and preflight run from app/");
  assert.ok(wf.includes("mise run preflight"), "preflight proves the vault references resolve");
});
