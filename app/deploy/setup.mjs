#!/usr/bin/env node
// Cross-platform bootstrap for a fresh dashboard deployment. This is the single
// implementation behind `mise run setup` on every OS; scripts/setup.ps1 and
// scripts/setup.sh are thin wrappers that only handle their shell's harness
// work (mise trust/install, preflight) and delegate here.
//
//   node deploy/setup.mjs [--source env|1password] [--vault <vault>]
//       [--target-vault <vault>] [--hostname <host>] [--emails <a@x,b@x>]
//       [--guest-local <name>] [--token-item <item>] [--keep-service-account]
//       [--repo <owner/name>] [--dry-run] [--bootstrap-only]
//
// Every flag also works as a mise usage_* / plain environment variable (see
// parseSetupArgs). Secrets are prompted for hidden, go to `op`/`gh` on stdin
// or via a 0o600 --template file, and are never printed or put on argv.
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { createInterface } from "node:readline";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { DeployError, OP_ITEMS, VALUE_RULES, defaultExec, findZone, getVaultSnapshot, makeApi, redact } from "./deploy.mjs";
import { parseDotenv } from "./with-settings.mjs";

export { OP_ITEMS, VALUE_RULES, findZone, getVaultSnapshot, makeApi, defaultExec };
export { parseDotenv };

const APP = join(dirname(fileURLToPath(import.meta.url)), "..");
export const TOKEN_ITEM = OP_ITEMS.CLOUDFLARE_API_TOKEN;
export const SETTINGS_ITEM = OP_ITEMS.CLOUDFLARE_HOSTNAME;
export const TFE_ITEM = OP_ITEMS.TF_ENCRYPTION;
export const EXPORT_TOKEN_ENVS = ["prd", "stg"];
export const EXPORT_TOKEN_ITEMS = Object.fromEntries(EXPORT_TOKEN_ENVS.map((envName) => [envName, OP_ITEMS[`CLOUDFLARE_D1_EXPORT_TOKEN_${envName.toUpperCase()}`]]));
export const EXPORT_TOKEN_VARS = EXPORT_TOKEN_ENVS.map((envName) => `CLOUDFLARE_D1_EXPORT_TOKEN_${envName.toUpperCase()}`);
export const LEGACY_ITEM = "ai-job-search";
export const DEFAULT_VAULT = "ai-job-search-bootstrap";
const NAMES = ["CLOUDFLARE_API_TOKEN", "CLOUDFLARE_HOSTNAME", "CLOUDFLARE_ACCESS_ALLOWED_EMAILS"];

function firstValue(...values) {
  for (const v of values) {
    if (v === undefined || v === null) continue;
    const s = Array.isArray(v) ? v.join(",") : String(v);
    if (s !== "") return s;
  }
  return undefined;
}
function truthy(v) {
  if (v === true) return true;
  if (v === undefined || v === null) return false;
  return !["", "false", "0"].includes(String(v).toLowerCase());
}

/** Parse setup CLI flags, falling back to mise usage_* then plain environment variables. */
export function parseSetupArgs(argv = [], env = {}) {
  const cli = {};
  const valueFlags = {
    "--source": "source", "--vault": "vault", "--target-vault": "vault",
    "--hostname": "hostname", "--host": "hostname", "--emails": "emails",
    "--guest-local": "guestLocal", "--token-item": "tokenItem", "--repo": "repo",
  };
  const boolFlags = {
    "--keep-service-account": "keepServiceAccount", "--dry-run": "dryRun", "--bootstrap-only": "bootstrapOnly",
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (boolFlags[arg]) { cli[boolFlags[arg]] = true; continue; }
    const eq = arg.startsWith("--") && arg.includes("=");
    const name = eq ? arg.slice(0, arg.indexOf("=")) : arg;
    if (valueFlags[name]) {
      const value = eq ? arg.slice(arg.indexOf("=") + 1) : argv[++i];
      if (value === undefined) throw new DeployError(`${name} needs a value.`);
      const key = valueFlags[name];
      // Repeated --emails accumulate as one comma-separated value.
      cli[key] = key === "emails" && cli[key] ? `${cli[key]},${value}` : value;
      continue;
    }
    if (arg.startsWith("--keep-service-account=")) { cli.keepServiceAccount = truthy(arg.slice("--keep-service-account=".length)); continue; }
    if (arg.startsWith("--dry-run=")) { cli.dryRun = truthy(arg.slice("--dry-run=".length)); continue; }
    if (arg.startsWith("--bootstrap-only=")) { cli.bootstrapOnly = truthy(arg.slice("--bootstrap-only=".length)); continue; }
    if (arg.startsWith("-")) throw new DeployError(`Unknown argument ${arg}.`);
    throw new DeployError(`Unknown argument ${arg}.`);
  }
  const vault = firstValue(cli.vault, env.usage_vault, env.usage_target_vault, env.OP_VAULT_BOOTSTRAP, DEFAULT_VAULT);
  const guestLocal = firstValue(cli.guestLocal, env.usage_guest_local, env.GUEST_LOCAL);
  const out = {
    source: firstValue(cli.source, env.usage_source, env.SOURCE),
    vault,
    targetVault: vault,
    hostname: firstValue(cli.hostname, env.usage_hostname, env.CLOUDFLARE_HOSTNAME),
    emails: firstValue(cli.emails, env.usage_emails, env.EMAILS, env.CLOUDFLARE_ACCESS_ALLOWED_EMAILS),
    guestLocal: guestLocal || undefined,
    tokenItem: firstValue(cli.tokenItem, env.usage_token_item),
    keepServiceAccount: cli.keepServiceAccount === true || (cli.keepServiceAccount === undefined && truthy(env.usage_keep_service_account) && env.usage_keep_service_account !== undefined),
    repo: firstValue(cli.repo, env.usage_repo, env.REPO),
    dryRun: cli.dryRun === true || truthy(env.usage_dry_run),
    bootstrapOnly: cli.bootstrapOnly === true || truthy(env.usage_bootstrap_only),
  };
  if (cli.keepServiceAccount === undefined && env.usage_keep_service_account === "false") out.keepServiceAccount = false;
  if (cli.keepServiceAccount === false) out.keepServiceAccount = false;
  return out;
}

function outText(result) {
  if (result == null) return "";
  if (typeof result === "string") return result;
  if (Array.isArray(result)) return "";
  if (typeof result === "object") return [result.stdout, result.output].filter((v) => typeof v === "string").join("");
  return String(result);
}
function statusOf(result) {
  if (result && typeof result === "object" && !Array.isArray(result)) {
    if (typeof result.status === "number") return result.status;
    if (typeof result.exitCode === "number") return result.exitCode;
  }
  return undefined;
}
function assertOk(result, cmd) {
  const st = statusOf(result);
  if (st !== undefined && st !== 0) {
    const text = [result.stderr, result.stdout, result.message].filter(Boolean).join("\n");
    const err = new DeployError(text || `${cmd} failed`);
    err.stderr = result.stderr || text; err.stdout = result.stdout || ""; err.status = st;
    throw err;
  }
  return result;
}
function textOfError(e) { return [e?.stderr, e?.stdout, e?.message].filter(Boolean).join("\n"); }

/** The OpenTofu state encryption key JSON, generated once and kept forever. */
export function newTfe() {
  const passphrase = randomBytes(48).toString("base64");
  return JSON.stringify({
    key_provider: { pbkdf2: { main: { passphrase } } },
    method: { aes_gcm: { main: { keys: "key_provider.pbkdf2.main" } } },
    state: { method: "method.aes_gcm.main", enforced: true },
    plan: { method: "method.aes_gcm.main", enforced: true },
  });
}

/** TF_ENCRYPTION from a dotenv object (or raw .env text), quotes stripped. */
export function getEnvTfe(dotenvOrText) {
  let obj = dotenvOrText;
  if (typeof dotenvOrText === "string") obj = parseDotenv(dotenvOrText);
  const v = obj && typeof obj === "object" ? obj.TF_ENCRYPTION : undefined;
  if (!v) return null;
  const s = String(v).trim();
  return (s.startsWith("'") && s.endsWith("'")) || (s.startsWith('"') && s.endsWith('"')) ? s.slice(1, -1) : s;
}

/**
 * Set or remove one NAME=value line in .env, BOM-free UTF-8. An empty/null
 * value removes the line. In dry-run nothing is written; the planned change
 * is logged instead. The third argument is an options object or a file path.
 */
export function setEnvLocal(name, value, opts = {}) {
  const o = typeof opts === "string" ? { envFile: opts } : (opts || {});
  const envFile = o.envFile || join(APP, ".env");
  const log = o.log || console.log;
  const dryRun = o.dryRun === true;
  if (dryRun) {
    log(value ? `DRY-RUN: set ${name} in app/.env` : `DRY-RUN: remove ${name} from app/.env`);
    return;
  }
  const readFile = o.readFile || readFileSync;
  const writeFile = o.writeFile || writeFileSync;
  const exists = o.existsSync || existsSync;
  let lines = [];
  if (exists(envFile)) {
    lines = String(readFile(envFile, "utf8")).split(/\r?\n/).filter((l) => l !== "" && !l.startsWith(`${name}=`));
  }
  if (value !== undefined && value !== null && value !== "") lines.push(`${name}=${value}`);
  writeFile(envFile, lines.length ? `${lines.join("\n")}\n` : "", { encoding: "utf8" });
}

const CHILD_SCRIPT = "process.stdout.write(JSON.stringify({token:process.env.BOOTSTRAP_TOKEN||null,hostname:process.env.BOOTSTRAP_HOSTNAME||null,emails:process.env.BOOTSTRAP_EMAILS||null,tfe:process.env.BOOTSTRAP_TFE||null}))";

function itemExists(items, title) {
  return (items || []).some((it) => it && (typeof it === "string" ? it === title : it.title === title));
}

/** Pure: the op:// references getExistingValues would resolve for the given needs. */
export function buildExistingRefs({ vault, items = [], source, needToken = false, needHostname = false, needEmails = false, needTfe = false } = {}) {
  const refs = [];
  if (needToken && itemExists(items, TOKEN_ITEM)) refs.push({ key: "token", envName: "BOOTSTRAP_TOKEN", ref: `op://${vault}/${TOKEN_ITEM}/credential` });
  if (needHostname && itemExists(items, SETTINGS_ITEM)) refs.push({ key: "hostname", envName: "BOOTSTRAP_HOSTNAME", ref: `op://${vault}/${SETTINGS_ITEM}/hostname` });
  if (needEmails && itemExists(items, SETTINGS_ITEM)) refs.push({ key: "emails", envName: "BOOTSTRAP_EMAILS", ref: `op://${vault}/${SETTINGS_ITEM}/allowed_emails` });
  if (needTfe) {
    const canonical = itemExists(items, TFE_ITEM);
    // Never read TF_ENCRYPTION in 1password mode when its item already exists:
    // the item is kept as-is, so its value is not needed. When it is missing,
    // the legacy pre-split ai-job-search/tf_encryption field carries over.
    if (!(source === "1password" && canonical)) {
      if (canonical) refs.push({ key: "tfe", envName: "BOOTSTRAP_TFE", ref: `op://${vault}/${TFE_ITEM}/password` });
      else if (itemExists(items, LEGACY_ITEM)) refs.push({ key: "tfe", envName: "BOOTSTRAP_TFE", ref: `op://${vault}/${LEGACY_ITEM}/tf_encryption` });
    }
  }
  return refs;
}

const CONCEALED_PLACEHOLDER = "<concealed by 1Password>";

/** A resolved value, or null when missing or masked by `op` to the concealed placeholder. */
export function unconcealed(value) {
  if (!value) return null;
  const s = String(value);
  return s.includes(CONCEALED_PLACEHOLDER) ? null : s;
}

/**
 * Read only the missing values the caller needs, and only from items the
 * vault snapshot proved exist: one batched `op run` (one desktop approval),
 * or none at all when 0 refs are needed. A failed multi-ref batch where the
 * token was requested falls back to a token-only `op run`. The temporary
 * env file is BOM-free UTF-8, mode 0o600, and always deleted.
 *
 * `--no-masking` is required here: `op run` otherwise replaces concealed
 * values printed by the child with "<concealed by 1Password>", which would
 * be parsed as if it were the token. Stdout is captured straight into
 * memory and never printed or logged, so unmasking this inner call is safe;
 * the outer wrappers keep masking. As a second line of defence, any value
 * that still contains the placeholder is treated as missing.
 */
export function getExistingValues(opts = {}) {
  const {
    vault, items = [], exec = defaultExec, source,
    writeFile = writeFileSync, removeFile = (p) => rmSync(p, { force: true }), tmpDir = tmpdir(),
    log = () => {},
  } = opts;
  const needs = {
    needToken: opts.needToken === true || opts.needs?.token === true,
    needHostname: opts.needHostname === true || opts.needs?.hostname === true,
    needEmails: opts.needEmails === true || opts.needs?.emails === true,
    needTfe: opts.needTfe === true || opts.needs?.tfe === true,
  };
  const empty = { token: null, hostname: null, emails: null, tfe: null };
  if (!vault) return empty;
  const refs = buildExistingRefs({ vault, items, source, ...needs });
  if (!refs.length) return empty;
  const runRefs = (someRefs) => {
    const tmpEnv = join(tmpDir, `op-seed-${randomBytes(8).toString("hex")}.env`);
    try {
      writeFile(tmpEnv, `${someRefs.map((r) => `${r.envName}=${r.ref}`).join("\n")}\n`, { encoding: "utf8", mode: 0o600 });
      const result = assertOk(exec("op", ["run", "--no-masking", "--env-file", tmpEnv, "--", process.execPath, "-e", CHILD_SCRIPT], { capture: true, captureStderr: true }), "op run");
      const text = outText(result).trim();
      if (!text) return null;
      return JSON.parse(text);
    } catch (e) {
      log(`op run failed: ${textOfError(e).split("\n")[0] || "unknown error"}`);
      return null;
    } finally {
      removeFile(tmpEnv);
    }
  };
  let parsed = runRefs(refs);
  const tokenRef = refs.find((r) => r.key === "token");
  if (!parsed && needs.needToken && tokenRef && refs.length > 1) {
    parsed = runRefs([tokenRef]);
  }
  if (!parsed) return empty;
  const pick = (key, envName) => unconcealed(parsed[key] ?? parsed[envName]);
  return { token: pick("token", "BOOTSTRAP_TOKEN"), hostname: pick("hostname", "BOOTSTRAP_HOSTNAME"), emails: pick("emails", "BOOTSTRAP_EMAILS"), tfe: pick("tfe", "BOOTSTRAP_TFE") };
}

/**
 * Read the settings item's hostname/allowed_emails BY UUID via `op item get`.
 * Fallback for when title-based `op run` resolution fails (for example an
 * archived same-title copy shadows the title): the snapshot id is
 * unambiguous. `--reveal` is required because both fields are CONCEALED;
 * stdout is captured into memory and never logged. Returns nulls when the
 * item has no id or the read fails; the values are used only for comparison
 * and to fill values the caller is still missing, never logged.
 */
export function getSettingsValuesById({ vault, items = [], exec = defaultExec, log = () => {} } = {}) {
  const empty = { hostname: null, emails: null };
  const item = (items || []).find((it) => it && typeof it === "object" && it.title === SETTINGS_ITEM && it.id);
  if (!vault || !item) return empty;
  try {
    const result = assertOk(exec("op", ["item", "get", String(item.id), "--vault", vault, "--format", "json", "--reveal"], { capture: true, captureStderr: true }), "op item get");
    const text = outText(result).trim();
    if (!text) return empty;
    const parsed = JSON.parse(text);
    const fields = Array.isArray(parsed?.fields) ? parsed.fields : [];
    const pick = (...keys) => {
      const field = fields.find((f) => f && (keys.includes(f.id) || keys.includes(f.label)));
      return field ? unconcealed(field.value) : null;
    };
    return { hostname: pick("hostname"), emails: pick("allowed_emails", "emails") };
  } catch (e) {
    log(`op item get for ${SETTINGS_ITEM} by id failed: ${textOfError(e).split("\n")[0] || "unknown error"}`);
    return empty;
  }
}

/**
 * UUIDs of archived copies of the settings item, discovered via
 * `op item list --include-archive` (the default list excludes the Archive).
 * A same-title item whose id is not one of the active snapshot ids can only
 * be an archived copy. Best-effort: failures return [].
 */
export function findArchivedSettingsIds({ vault, items = [], exec = defaultExec, log = () => {} } = {}) {
  if (!vault) return [];
  try {
    const activeIds = new Set((items || []).filter((it) => it && typeof it === "object" && it.title === SETTINGS_ITEM && it.id).map((it) => String(it.id)));
    const result = assertOk(exec("op", ["item", "list", "--vault", vault, "--include-archive", "--format", "json"], { capture: true, captureStderr: true }), "op item list");
    const text = outText(result).trim();
    if (!text) return [];
    const parsed = JSON.parse(text);
    const list = Array.isArray(parsed) ? parsed : [];
    return list.filter((it) => it && typeof it === "object" && it.title === SETTINGS_ITEM && it.id && !activeIds.has(String(it.id))
      && (activeIds.size > 0 || it.archived === true || it.trashed === true))
      .map((it) => String(it.id));
  } catch (e) {
    log(`listing archived ${SETTINGS_ITEM} items failed: ${textOfError(e).split("\n")[0] || "unknown error"}`);
    return [];
  }
}

/** The item id in an `op item delete --archive` JSON result, when it carries one. */
function archivedIdFromOutput(result) {
  const text = outText(result).trim();
  if (!text) return null;
  try {
    const parsed = JSON.parse(text);
    const first = Array.isArray(parsed) ? parsed[0] : parsed;
    return first?.id ? String(first.id) : null;
  } catch { return null; }
}

/**
 * Create a 1Password item from a --template file (mode 0o600, deleted in
 * finally). Stdout, which echoes the secret fields, is never printed; stderr
 * is logged only on error.
 */
export function createOpItem(vault, item, opts = {}) {
  const { exec = defaultExec, log = console.log, dryRun = false, writeFile = writeFileSync, removeFile = (p) => rmSync(p, { force: true }), tmpDir = tmpdir() } = opts;
  const label = `op item create in vault ${vault}`;
  if (dryRun) { log(`DRY-RUN: ${label}`); return; }
  log(`==> ${label}`);
  const tmpFile = join(tmpDir, `op-item-${randomBytes(8).toString("hex")}.json`);
  try {
    writeFile(tmpFile, JSON.stringify(item), { encoding: "utf8", mode: 0o600 });
    assertOk(exec("op", ["item", "create", "--vault", vault, "--template", tmpFile], { capture: true, captureStderr: true }), "op item create");
  } catch (e) {
    const extraSecrets = (item?.fields || []).filter((f) => f && f.type === "CONCEALED" && typeof f.value === "string" && f.value.length >= 6).map((f) => f.value);
    const redactedText = redact(textOfError(e).trim(), { extraSecrets });
    if (redactedText) log(redactedText);
    const err = new DeployError(redactedText || "op item create failed");
    if (e?.stderr) err.stderr = redact(String(e.stderr), { extraSecrets });
    if (e?.stdout) err.stdout = redact(String(e.stdout), { extraSecrets });
    if (typeof e?.status === "number") err.status = e.status;
    else if (typeof e?.exitCode === "number") err.status = e.exitCode;
    throw err;
  } finally {
    removeFile(tmpFile);
  }
}

/** `gh secret set` with the value on a real stdin pipe, never on argv. */
export function ghSecretSet(name, repo, value, exec = defaultExec) {
  return assertOk(exec("gh", ["secret", "set", name, "-R", repo], { capture: true, captureStderr: true, input: String(value) }), "gh secret set");
}

/**
 * Pick the D1 permission group for an export-only token. Cloudflare's D1
 * Export API requires D1 Write (UI label D1: Edit), NOT D1 Read or D1
 * Metadata Read, so only write/edit-flavoured account-scoped D1 groups are
 * eligible, in strict tier order: exact D1 Write, exact D1 Edit, then any
 * D1 group mentioning write/edit. Ties break by name, then id, so the choice
 * is deterministic. Null when no write-capable D1 group exists.
 */
export function pickD1PermissionGroup(groups) {
  const named = (g) => String(g?.name || g?.label || "").trim();
  const d1 = (Array.isArray(groups) ? groups : []).filter((g) => g && g.id
    && /\bd1\b/i.test(named(g))
    && (!Array.isArray(g.scopes) || g.scopes.length === 0 || g.scopes.includes("com.cloudflare.api.account")));
  const byNameThenId = (a, b) => {
    const an = named(a), bn = named(b);
    if (an !== bn) return an < bn ? -1 : 1;
    return String(a.id) < String(b.id) ? -1 : String(a.id) > String(b.id) ? 1 : 0;
  };
  const exactWrite = d1.filter((g) => /^d1\s+write$/i.test(named(g))).sort(byNameThenId);
  if (exactWrite.length) return exactWrite[0];
  const exactEdit = d1.filter((g) => /^d1\s+edit$/i.test(named(g))).sort(byNameThenId);
  if (exactEdit.length) return exactEdit[0];
  const anyWriteEdit = d1.filter((g) => /\b(write|edit)\b/i.test(named(g))).sort(byNameThenId);
  if (anyWriteEdit.length) return anyWriteEdit[0];
  return null;
}

/**
 * Find the account-scoped D1 Write permission group: first the name-filtered
 * query (one request on real accounts and standard mocks), otherwise
 * paginate the full list (stopping on a short page or repeated ids, so
 * endpoints that ignore `page` cannot loop forever).
 */
export async function findD1WritePermissionGroup(api, accountId) {
  const filtered = await api(`/accounts/${accountId}/tokens/permission_groups?name=D1%20Write&scope=com.cloudflare.api.account`);
  const pickedFirst = pickD1PermissionGroup(filtered);
  if (pickedFirst) return pickedFirst;
  const seenIds = new Set();
  for (let page = 1; page <= 25; page += 1) {
    const batch = await api(`/accounts/${accountId}/tokens/permission_groups?per_page=100&page=${page}`);
    const picked = pickD1PermissionGroup(batch);
    if (picked) return picked;
    if (!Array.isArray(batch) || batch.length < 20) break;
    let newCount = 0;
    for (const g of batch) {
      if (g?.id && !seenIds.has(String(g.id))) { seenIds.add(String(g.id)); newCount += 1; }
    }
    if (newCount === 0) break;
  }
  return null;
}

/**
 * Mint one environment's export-only D1 token through the Cloudflare API and
 * return {value, validFrom, permissionGroup}; the value is returned once here
 * and never logged. Failures are wrapped so the error names the fix: grant
 * the deploy token Account API Tokens: Edit (Account API Tokens Write), or
 * create the token in the dashboard with D1: Edit (D1 Write) and store its
 * credential where `source` says (1Password item vs env/GitHub secret).
 */
export async function mintD1ExportToken(envName, { api, accountId, source = "1password", deployToken, permissionGroup } = {}) {
  const name = EXPORT_TOKEN_ITEMS[envName];
  if (!name) throw new DeployError(`unknown environment ${envName} for the D1 export token`);
  const redactCtx = { account: accountId, extraSecrets: [deployToken].filter((v) => typeof v === "string" && v.length >= 6) };
  const varName = `CLOUDFLARE_D1_EXPORT_TOKEN_${envName.toUpperCase()}`;
  const targetHint = source === "env" ? `set ${varName} in the environment (or app/.env) or as a GitHub secret, and re-run setup.` : `paste its credential into the 1Password item ${name}, and re-run setup.`;
  const fail = (detail) => new DeployError(`Could not mint the ${envName} D1 export token (${name}): creation needs Account API Tokens: Edit (Account API Tokens Write) on the deploy token. Grant it in the token's policies (same value), or create a token in the dashboard with D1: Edit (D1 Write) permission, ${targetHint}` + (detail ? ` Cloudflare said: ${redact(String(detail), redactCtx)}` : ""));
  let group = permissionGroup || null;
  let created;
  try {
    if (!group) group = await findD1WritePermissionGroup(api, accountId);
    if (group) {
      created = await api(`/accounts/${accountId}/tokens`, {
        method: "POST",
        body: {
          name,
          policies: [{
            effect: "allow",
            permission_groups: [{ id: group.id }],
            resources: { [`com.cloudflare.api.account.${accountId}`]: "*" },
          }],
        },
      });
    }
  } catch (e) {
    throw fail(e?.message || e);
  }
  if (!group) throw fail("no D1 Write permission group found for this account");
  const value = created?.value;
  if (!value) throw fail("the create response carried no token value");
  const stamp = created.created_on || created.created_at || "";
  return { value: String(value), validFrom: stamp ? String(stamp).slice(0, 10) : null, permissionGroup: group };
}

function deleteQuietly(exec, cmd, args) {
  try { assertOk(exec(cmd, args, { capture: true, captureStderr: true }), cmd); } catch { /* deleting an absent setting is fine */ }
}

/**
 * Hidden prompt: with a TTY, stdin goes into raw mode so nothing echoes;
 * the buffered characters are never written anywhere. Injectable input and
 * output make every path testable offline.
 */
export async function promptHidden(message, { input = process.stdin, output = process.stderr } = {}) {
  const promptText = String(message || "");
  try { output?.write?.(promptText.endsWith(" ") || promptText.endsWith("\n") ? promptText : `${promptText} `); } catch { /* output is best-effort */ }
  const isTty = Boolean(input?.isTTY) && typeof input.setRawMode === "function";
  let buf = "";
  return await new Promise((resolve, reject) => {
    let settled = false;
    const finish = (value) => {
      if (settled) return; settled = true;
      cleanup();
      try { output?.write?.("\n"); } catch { /* ignore */ }
      resolve(value);
    };
    const fail = (err) => {
      if (settled) return; settled = true;
      cleanup();
      try { output?.write?.("\n"); } catch { /* ignore */ }
      reject(err);
    };
    const onData = (chunk) => {
      const s = Buffer.isBuffer(chunk) ? chunk.toString("utf8") : String(chunk);
      for (const ch of s) {
        if (ch === "\r" || ch === "\n") { finish(buf); return; }
        if (ch === "\x03") { fail(new DeployError("prompt cancelled")); return; }
        if (ch === "\x04") { finish(buf); return; }
        if (ch === "\x7f" || ch === "\b") { buf = buf.slice(0, -1); continue; }
        buf += ch;
      }
    };
    const onEnd = () => finish(buf);
    const cleanup = () => {
      try { input?.off?.("data", onData); } catch { /* ignore */ }
      try { input?.off?.("end", onEnd); } catch { /* ignore */ }
      if (isTty) { try { input.setRawMode(false); } catch { /* ignore */ } }
      try { input?.pause?.(); } catch { /* ignore */ }
    };
    if (isTty) { try { input.setRawMode(true); } catch { /* non-raw fallback still masks via no echo here */ } }
    input?.on?.("data", onData);
    input?.once?.("end", onEnd);
    try { input?.resume?.(); } catch { /* ignore */ }
  });
}
export const promptSecret = promptHidden;
export const readHidden = promptHidden;

async function defaultAskText(message, { input = process.stdin, output = process.stderr } = {}) {
  if (input?.isTTY && typeof createInterface === "function") {
    const rl = createInterface({ input, output, terminal: true });
    try { return String(await rl.question(`${message} `)).trim(); } finally { rl.close(); }
  }
  return (await promptHidden(message, { input, output })).trim();
}

function readDotenvFile(envFile, { readFile = readFileSync, exists = existsSync } = {}) {
  try {
    if (!exists(envFile)) return {};
    return parseDotenv(String(readFile(envFile, "utf8")));
  } catch { return {}; }
}

/**
 * Run the bootstrap. All side effects go through the injectable deps
 * (exec, fetchFn, prompt/promptHidden, log, envFile and the fs functions),
 * so every branch is testable offline with no live `op` call.
 */
export async function runSetup(opts = {}) {
  const argv = Array.isArray(opts) ? opts : (opts.argv || []);
  const o = Array.isArray(opts) ? {} : opts;
  const env = o.env || process.env;
  const parsed = parseSetupArgs(Array.isArray(argv) ? argv : [], env);
  const pick = (key, ...fallbacks) => {
    if (o[key] !== undefined) return o[key];
    for (const f of fallbacks) if (o[f] !== undefined) return o[f];
    return parsed[key];
  };
  const dryRun = pick("dryRun") === true;
  const log = o.log || console.log;
  const exec = o.exec || defaultExec;
  const fetchFn = o.fetchFn || fetch;
  const envFile = o.envFile || join(APP, ".env");
  const writeFile = o.writeFile || writeFileSync;
  const readFile = o.readFile || readFileSync;
  const removeFile = o.removeFile || ((p) => rmSync(p, { force: true }));
  const existsFn = o.existsSync || existsSync;
  const tmpDir = o.tmpDir || tmpdir();
  const fsDeps = { envFile, dryRun, log, readFile, writeFile, existsSync: existsFn };
  const promptInput = o.promptInput || o.stdin || process.stdin;
  const promptOutput = o.promptOutput || o.stdout || process.stderr;
  const promptsObj = (o.prompt && typeof o.prompt === "object") ? o.prompt : null;
  const askText = async (message) => {
    if (typeof o.promptText === "function") return String(await o.promptText(message) ?? "").trim();
    if (promptsObj && typeof (promptsObj.text || promptsObj.promptText) === "function") return String(await (promptsObj.text || promptsObj.promptText)(message) ?? "").trim();
    if (typeof o.prompt === "function") return String(await o.prompt(message, "text") ?? "").trim();
    return defaultAskText(message, { input: promptInput, output: promptOutput });
  };
  const askHidden = async (message) => {
    if (typeof o.promptHidden === "function") return String(await o.promptHidden(message) ?? "");
    if (typeof o.promptSecret === "function") return String(await o.promptSecret(message) ?? "");
    if (promptsObj && typeof (promptsObj.hidden || promptsObj.promptHidden) === "function") return String(await (promptsObj.hidden || promptsObj.promptHidden)(message) ?? "");
    if (typeof o.prompt === "function") return String(await o.prompt(message, "hidden") ?? "");
    return promptHidden(message, { input: promptInput, output: promptOutput });
  };
  const step = (name, fn) => {
    if (dryRun) { log(`DRY-RUN: ${name}`); return undefined; }
    log(`==> ${name}`);
    return fn();
  };

  let source = pick("source");
  if (!source && !dryRun) source = await askText("Where should the settings live? (env / 1password)");
  if (!source) source = "1password";
  if (!["env", "1password"].includes(source)) throw new DeployError("source must be env or 1password");
  const vault = pick("vault", "targetVault") || DEFAULT_VAULT;
  let hostname = pick("hostname");
  let emails = pick("emails", "allowedEmails");
  let repo = pick("repo");
  const guestLocalRaw = pick("guestLocal");
  const guestLocal = guestLocalRaw ? String(guestLocalRaw).trim() : "";
  const adopt = pick("tokenItem") || null;
  const keepSa = pick("keepServiceAccount") === true;
  const bootstrapOnly = pick("bootstrapOnly") === true;

  if (!repo && !dryRun) {
    try {
      const out = outText(assertOk(exec("gh", ["repo", "view", "--json", "nameWithOwner", "-q", ".nameWithOwner"], { capture: true, captureStderr: true }), "gh")).trim();
      if (out) repo = out;
    } catch { /* falls back below */ }
  }
  if (!repo) repo = "<current-repo>";

  log(`==> bootstrap (source=${source}, vault=${vault}, repo=${repo})`);

  const dotenv = o.dotenv || readDotenvFile(envFile, { readFile, exists: existsFn });
  const envTfe = getEnvTfe(dotenv);
  let existingItems = [];
  let snapshotVault = vault;
  if (!dryRun) {
    if (source === "1password") {
      log(`==> ensure vault ${vault}`);
      existingItems = getVaultSnapshot(vault, { exec, createIfMissing: true }) || [];
    } else if (env.OP_VAULT_BOOTSTRAP && !envTfe) {
      snapshotVault = env.OP_VAULT_BOOTSTRAP;
      log(`==> list items in vault ${snapshotVault} (for the state key)`);
      existingItems = getVaultSnapshot(snapshotVault, { exec, createIfMissing: false }) || [];
    }
  } else if (source === "1password") {
    log(`DRY-RUN: ensure vault ${vault}`);
  }
  const existsItem = (title) => itemExists(existingItems, title);
  const rememberItem = (title, category) => { if (!dryRun && !existsItem(title)) existingItems = [...existingItems, { title, category }]; };

  let token = env.CLOUDFLARE_API_TOKEN || null;
  let tokenFromItem = false;
  let existingSettings = null;

  if (source === "1password") {
    if (adopt && adopt !== TOKEN_ITEM && !dryRun) {
      if (existsItem(TOKEN_ITEM)) throw new DeployError(`${TOKEN_ITEM} already exists in ${vault}: archive it first, or drop --token-item`);
      const adoptItem = existingItems.find((it) => it && typeof it === "object" && (it.title === adopt || it.id === adopt));
      if (!adoptItem || adoptItem.category !== "API_CREDENTIAL") throw new DeployError(`--token-item ${adopt} is not an API Credential item`);
      step(`adopt ${adopt} as ${TOKEN_ITEM}`, () => assertOk(exec("op", ["item", "edit", adopt, "--vault", vault, "--title", TOKEN_ITEM], { capture: true, captureStderr: true }), "op item edit"));
      existingItems = existingItems.map((it) => (it && typeof it === "object" && (it.title === adopt || it.id === adopt) ? { ...it, title: TOKEN_ITEM } : it));
    }
    const settingsExists = existsItem(SETTINGS_ITEM);
    if (!dryRun && (!token || !hostname || !emails || settingsExists)) {
      const existing = getExistingValues({
        vault, items: existingItems, exec, source, writeFile, removeFile, tmpDir, log,
        needToken: !token, needHostname: !hostname || settingsExists, needEmails: !emails || settingsExists, needTfe: false,
      });
      if (settingsExists && (existing.hostname == null || existing.emails == null)) {
        // Title-based refs can fail when an archived same-title copy shadows
        // resolution; the snapshot UUID is unambiguous. Comparison only.
        const byId = getSettingsValuesById({ vault, items: existingItems, exec, log });
        if (existing.hostname == null) existing.hostname = byId.hostname;
        if (existing.emails == null) existing.emails = byId.emails;
      }
      if (settingsExists) existingSettings = { hostname: existing.hostname, emails: existing.emails };
      if (!hostname && existing.hostname) hostname = existing.hostname;
      if (!emails && existing.emails) emails = existing.emails;
      if (!token && existing.token) { token = existing.token; tokenFromItem = true; }
    }
  }

  if (!hostname) {
    hostname = dryRun ? "dashboard.example.com" : await askText("Dashboard hostname on a zone in your Cloudflare account");
  }
  if (!emails) {
    emails = dryRun ? "you@example.com" : await askText("Sign-in email(s), comma-separated");
  }
  if (!token) {
    token = dryRun ? "<token>" : await askHidden("Cloudflare API token");
  }
  if (!dryRun) {
    if (VALUE_RULES.CLOUDFLARE_HOSTNAME && !VALUE_RULES.CLOUDFLARE_HOSTNAME[0](String(hostname))) throw new DeployError(VALUE_RULES.CLOUDFLARE_HOSTNAME[1]);
    if (VALUE_RULES.CLOUDFLARE_ACCESS_ALLOWED_EMAILS && !VALUE_RULES.CLOUDFLARE_ACCESS_ALLOWED_EMAILS[0](String(emails))) throw new DeployError(VALUE_RULES.CLOUDFLARE_ACCESS_ALLOWED_EMAILS[1]);
  }

  let zone = "example.com";
  let zoneAccount = "";
  if (!dryRun) {
    const api = makeApi({ CLOUDFLARE_API_TOKEN: token }, fetchFn);
    const found = await findZone(api, String(hostname).toLowerCase());
    zone = found.name; zoneAccount = found.account;
  }

  if (guestLocal) {
    const guest = `${guestLocal}@${zone}`;
    const list = String(emails).split(",").map((s) => s.trim()).filter(Boolean);
    if (!list.includes(guest)) {
      emails = list.length ? `${emails},${guest}` : guest;
      log(`guest alias added: ${guest}`);
    }
  }

  let validFrom = "-";
  let expires = "-";
  if (!dryRun) {
    const api = makeApi({ CLOUDFLARE_API_TOKEN: token }, fetchFn);
    let verify;
    try { verify = await api("/user/tokens/verify"); } catch { verify = await api(`/accounts/${zoneAccount}/tokens/verify`); }
    if (!verify || verify.status !== "active") throw new DeployError("the Cloudflare token is not active");
    validFrom = verify.not_before ? String(verify.not_before).slice(0, 10) : "-";
    expires = verify.expires_on ? String(verify.expires_on).slice(0, 10) : "-";
  }

  // One export-only D1 token per environment, minted when missing: a
  // 1Password API Credential item in 1password mode, a GitHub secret in env
  // mode. Minted values go straight to their store and are never logged.
  // The D1 Write group is discovered once and reused for every environment.
  let cachedD1Group = null;
  const redactGhError = (e, secrets) => {
    const extraSecrets = (secrets || []).filter((v) => typeof v === "string" && v.length >= 6);
    const ctx = { account: zoneAccount, extraSecrets };
    const msg = redact(textOfError(e).trim() || e?.message || "gh secret set failed", ctx);
    const err = new DeployError(msg);
    if (e?.stderr) err.stderr = redact(String(e.stderr), ctx);
    if (e?.stdout) err.stdout = redact(String(e.stdout), ctx);
    if (typeof e?.status === "number") err.status = e.status;
    else if (typeof e?.exitCode === "number") err.status = e.exitCode;
    return err;
  };
  const ensureExportToken = async (envName, ghSecretNames = new Set()) => {
    const varName = `CLOUDFLARE_D1_EXPORT_TOKEN_${envName.toUpperCase()}`;
    const itemName = EXPORT_TOKEN_ITEMS[envName];
    const rawSupplied = env[varName] || dotenv?.[varName];
    if (source === "1password") {
      if (existsItem(itemName)) {
        log(`Keeping the 1Password item ${itemName} (already exists).`);
        return;
      }
      const supplied = rawSupplied && !String(rawSupplied).trim().startsWith("op://") ? String(rawSupplied) : "";
      if (supplied) {
        await step(`adopt D1 export token ${itemName}`, async () => {
          createOpItem(vault, {
            title: itemName, category: "API_CREDENTIAL",
            fields: [
              { id: "credential", label: "credential", type: "CONCEALED", value: supplied },
              { id: "hostname", label: "hostname", type: "STRING", value: "api.cloudflare.com" },
            ],
          }, { exec, log, dryRun, writeFile, removeFile, tmpDir });
          rememberItem(itemName, "API_CREDENTIAL");
        });
        return;
      }
      await step(`mint D1 export token ${itemName}`, async () => {
        const minted = await mintD1ExportToken(envName, { api: makeApi({ CLOUDFLARE_API_TOKEN: token }, fetchFn), accountId: zoneAccount, source, deployToken: token, permissionGroup: cachedD1Group });
        cachedD1Group = minted.permissionGroup || cachedD1Group;
        createOpItem(vault, {
          title: itemName, category: "API_CREDENTIAL",
          fields: [
            { id: "credential", label: "credential", type: "CONCEALED", value: minted.value },
            { id: "hostname", label: "hostname", type: "STRING", value: "api.cloudflare.com" },
            ...(minted.validFrom ? [{ id: "validFrom", label: "valid from", type: "DATE", value: minted.validFrom }] : []),
          ],
        }, { exec, log, dryRun, writeFile, removeFile, tmpDir });
        rememberItem(itemName, "API_CREDENTIAL");
      });
      return;
    }
    const supplied = rawSupplied;
    if (supplied) {
      await step(`gh secret set ${varName}`, async () => {
        try { ghSecretSet(varName, repo, supplied, exec); } catch (e) { throw redactGhError(e, [supplied, token]); }
      });
      return;
    }
    if (ghSecretNames.has(varName)) {
      log(`Keeping the GitHub secret ${varName} (already set).`);
      return;
    }
    await step(`mint D1 export token ${itemName} + gh secret set ${varName}`, async () => {
      const minted = await mintD1ExportToken(envName, { api: makeApi({ CLOUDFLARE_API_TOKEN: token }, fetchFn), accountId: zoneAccount, source: "env", deployToken: token, permissionGroup: cachedD1Group });
      cachedD1Group = minted.permissionGroup || cachedD1Group;
      try { ghSecretSet(varName, repo, minted.value, exec); } catch (e) { throw redactGhError(e, [minted.value, token]); }
    });
  };

  if (source === "1password") {
    if (!existsItem(TFE_ITEM)) {
      let tfe = envTfe;
      if (!tfe && !dryRun) {
        const carried = getExistingValues({ vault, items: existingItems, exec, source, writeFile, removeFile, tmpDir, log, needTfe: true });
        if (carried.tfe) tfe = carried.tfe;
      }
      if (!tfe) tfe = newTfe();
      createOpItem(vault, {
        title: TFE_ITEM, category: "PASSWORD",
        fields: [
          { id: "password", type: "CONCEALED", purpose: "PASSWORD", label: "password", value: tfe },
          { id: "notesPlain", type: "STRING", purpose: "NOTES", label: "notesPlain", value: "OpenTofu state and plan encryption (TF_ENCRYPTION) for the dashboard deploy. Generated by mise run setup. Never edit or delete it: without it the encrypted state in R2 is unreadable." },
        ],
      }, { exec, log, dryRun, writeFile, removeFile, tmpDir });
      rememberItem(TFE_ITEM, "PASSWORD");
    }
    if (tokenFromItem) {
      const args = [];
      if (validFrom !== "-") args.push(`validFrom=${validFrom}`);
      if (expires !== "-") args.push(`expires=${expires}`);
      if (args.length) {
        step(`op item edit ${TOKEN_ITEM} dates`, () => {
          assertOk(exec("op", ["item", "edit", TOKEN_ITEM, "--vault", vault, ...args], { capture: true, captureStderr: true }), "op item edit");
        });
      }
    } else {
      if (existsItem(TOKEN_ITEM)) {
        step(`archive existing ${TOKEN_ITEM}`, () => assertOk(exec("op", ["item", "delete", TOKEN_ITEM, "--vault", vault, "--archive"], { capture: true, captureStderr: true }), "op item delete"));
      }
      const fields = [
        { id: "credential", label: "credential", type: "CONCEALED", value: token },
        { id: "hostname", label: "hostname", type: "STRING", value: "api.cloudflare.com" },
        ...(validFrom !== "-" ? [{ id: "validFrom", label: "valid from", type: "DATE", value: validFrom }] : []),
        ...(expires !== "-" ? [{ id: "expires", label: "expires", type: "DATE", value: expires }] : []),
      ];
      createOpItem(vault, { title: TOKEN_ITEM, category: "API_CREDENTIAL", fields }, { exec, log, dryRun, writeFile, removeFile, tmpDir });
      rememberItem(TOKEN_ITEM, "API_CREDENTIAL");
    }
    if (expires === "-") log("note: the Cloudflare token never expires; consider a token with an expiry date.");
    const settingsItemId = () => {
      const found = existingItems.find((it) => it && typeof it === "object" && it.title === SETTINGS_ITEM && it.id);
      return found ? String(found.id) : null;
    };
    const deleteArchivedSettingsById = (id) => {
      // Best-effort cleanup of an archived same-title copy, which can shadow
      // title-based `op run` resolution. `op item delete` has no
      // permanent-delete flag (its --help lists only --archive/--vault;
      // permanent destruction is a 1Password app action), so deleting the
      // archived item by UUID is the strongest CLI cleanup available. Never
      // fail setup for it, but never swallow it silently either.
      try {
        step(`delete archived ${SETTINGS_ITEM} copy`, () => assertOk(exec("op", ["item", "delete", id, "--vault", vault], { capture: true, captureStderr: true }), "op item delete"));
      } catch (e) {
        log(`warning: could not delete the archived ${SETTINGS_ITEM} item (${id}): ${textOfError(e).split("\n")[0] || "unknown error"} — purge it in the 1Password app (Archive, then Recently Deleted) if secret resolution still fails.`);
      }
    };
    if (existsItem(SETTINGS_ITEM) && existingSettings
      && existingSettings.hostname != null && existingSettings.emails != null
      && String(existingSettings.hostname).trim() === String(hostname).trim()
      && String(existingSettings.emails).trim() === String(emails).trim()) {
      log(`Keeping the 1Password item ${SETTINGS_ITEM} (values unchanged).`);
      for (const archivedId of findArchivedSettingsIds({ vault, items: existingItems, exec, log })) deleteArchivedSettingsById(archivedId);
    } else {
      let archivedSettingsId = null;
      if (existsItem(SETTINGS_ITEM)) {
        const snapshotId = settingsItemId();
        step(`archive existing ${SETTINGS_ITEM}`, () => {
          const archived = assertOk(exec("op", ["item", "delete", SETTINGS_ITEM, "--vault", vault, "--archive"], { capture: true, captureStderr: true }), "op item delete");
          archivedSettingsId = archivedIdFromOutput(archived) || snapshotId;
        });
      }
      createOpItem(vault, {
        title: SETTINGS_ITEM, category: "SECURE_NOTE",
        fields: [
          { id: "hostname", label: "hostname", type: "CONCEALED", value: hostname },
          { id: "allowed_emails", label: "allowed_emails", type: "CONCEALED", value: emails },
        ],
      }, { exec, log, dryRun, writeFile, removeFile, tmpDir });
      rememberItem(SETTINGS_ITEM, "SECURE_NOTE");
      if (archivedSettingsId) deleteArchivedSettingsById(archivedSettingsId);
    }
    for (const envName of EXPORT_TOKEN_ENVS) await ensureExportToken(envName);

    if (!keepSa) {
      step("create CI service account + GitHub secret", () => {
        const saName = `ai-job-search-ci-${(o.today ? String(o.today).replace(/-/g, "") : new Date().toISOString().slice(0, 10).replace(/-/g, ""))}`;
        const saToken = outText(assertOk(exec("op", ["service-account", "create", saName, "--vault", `${vault}:read_items,write_items`, "--raw"], { capture: true, captureStderr: true }), "op service-account create")).trim();
        ghSecretSet("OP_SERVICE_ACCOUNT_TOKEN", repo, saToken, exec);
      });
    }
    // --bootstrap-only: vault items only, no GitHub settings writes. Used by the CI bootstrap workflow
    // (whose contents: read token cannot write repository variables or secrets; both are already set —
    // they are how CI authenticated) and by setup.ps1 -BootstrapOnly. Everything above this tail
    // (vault snapshot, existing-value reads, token verify, TF_ENCRYPTION, settings item, export-token
    // mint/keep) runs exactly as before; the env-mode branch below is unchanged.
    if (bootstrapOnly) {
      log("bootstrap-only: skipping GitHub variable/secret updates (already configured; CI token cannot write them)");
    } else {
      step("gh variable set OP_VAULT_BOOTSTRAP + app/.env", () => assertOk(exec("gh", ["variable", "set", "OP_VAULT_BOOTSTRAP", "-R", repo, "--body", vault], { capture: true, captureStderr: true }), "gh variable set"));
      setEnvLocal("OP_VAULT_BOOTSTRAP", vault, fsDeps);
      step("remove legacy OP_VAULT variable", () => deleteQuietly(exec, "gh", ["variable", "delete", "OP_VAULT", "-R", repo]));
      setEnvLocal("OP_VAULT", null, fsDeps);
      for (const n of [...NAMES, "TF_ENCRYPTION", ...EXPORT_TOKEN_VARS]) {
        step(`remove GitHub secret + app/.env entry ${n}`, () => deleteQuietly(exec, "gh", ["secret", "delete", n, "-R", repo]));
        setEnvLocal(n, null, fsDeps);
      }
      log(`1Password mode: OP_VAULT_BOOTSTRAP=${vault} (repository variable and app/.env); Cloudflare GitHub secrets and app/.env entries removed.`);
    }
  } else {
    let tfe = envTfe;
    if (!tfe && snapshotVault && !dryRun && (env.OP_VAULT_BOOTSTRAP || existsItem(LEGACY_ITEM) || existsItem(TFE_ITEM))) {
      const carried = getExistingValues({ vault: snapshotVault, items: existingItems, exec, source: "env", writeFile, removeFile, tmpDir, log, needTfe: true });
      if (carried.tfe) tfe = carried.tfe;
    }
    let ghSecretNames = new Set();
    if (!dryRun && (!tfe || EXPORT_TOKEN_ENVS.some((envName) => {
      const varName = `CLOUDFLARE_D1_EXPORT_TOKEN_${envName.toUpperCase()}`;
      return !env[varName] && !dotenv?.[varName];
    }))) {
      try {
        const out = outText(assertOk(exec("gh", ["secret", "list", "-R", repo, "--json", "name", "--jq", ".[].name"], { capture: true, captureStderr: true }), "gh secret list"));
        ghSecretNames = new Set(out.split(/\r?\n/).map((s) => s.trim()).filter(Boolean));
      } catch { /* no readable secret list: generate and set below */ }
    }
    let keepExistingTfe = false;
    if (!tfe && ghSecretNames.has("TF_ENCRYPTION")) {
      keepExistingTfe = true;
      log("Keeping the GitHub secret TF_ENCRYPTION (no local copy found, so it is not replaced).");
    }
    if (!keepExistingTfe) {
      if (!tfe) tfe = newTfe();
      step("gh secret set TF_ENCRYPTION + app/.env", () => ghSecretSet("TF_ENCRYPTION", repo, tfe, exec));
      setEnvLocal("TF_ENCRYPTION", `'${tfe}'`, fsDeps);
    }
    step("gh secret set CLOUDFLARE_API_TOKEN/CLOUDFLARE_HOSTNAME/CLOUDFLARE_ACCESS_ALLOWED_EMAILS", () => {
      ghSecretSet("CLOUDFLARE_API_TOKEN", repo, token, exec);
      ghSecretSet("CLOUDFLARE_HOSTNAME", repo, hostname, exec);
      ghSecretSet("CLOUDFLARE_ACCESS_ALLOWED_EMAILS", repo, emails, exec);
    });
    for (const envName of EXPORT_TOKEN_ENVS) await ensureExportToken(envName, ghSecretNames);
    step("remove OP_VAULT_BOOTSTRAP/OP_VAULT variables + service-account secret", () => {
      deleteQuietly(exec, "gh", ["variable", "delete", "OP_VAULT_BOOTSTRAP", "-R", repo]);
      deleteQuietly(exec, "gh", ["variable", "delete", "OP_VAULT", "-R", repo]);
      deleteQuietly(exec, "gh", ["secret", "delete", "OP_SERVICE_ACCOUNT_TOKEN", "-R", repo]);
    });
    setEnvLocal("OP_VAULT_BOOTSTRAP", null, fsDeps);
    setEnvLocal("OP_VAULT", null, fsDeps);
    log("env mode: GitHub secrets set (the three settings, TF_ENCRYPTION, and per-environment D1 export tokens); OP_VAULT_BOOTSTRAP removed. TF_ENCRYPTION is also in app/.env: keep a copy, since losing it makes the state unreadable. For local tasks, put the three settings in app/.env too.");
  }

  log("Check: mise run settings, then mise run preflight. Then open a PR or run the Dashboard workflow (plan).");
  return { source, vault, targetVault: vault, repo, hostname: String(hostname), emails: String(emails), allowedEmails: String(emails), dryRun, tokenFromItem, bootstrapOnly };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  runSetup({ argv: process.argv.slice(2), env: process.env }).catch((e) => {
    console.error(e instanceof DeployError ? `error: ${e.message}` : e);
    process.exit(1);
  });
}
