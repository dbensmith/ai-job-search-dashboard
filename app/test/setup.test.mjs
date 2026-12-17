import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough, Readable } from "node:stream";
import {
  TOKEN_ITEM, SETTINGS_ITEM, TFE_ITEM, EXPORT_TOKEN_ITEMS, EXPORT_TOKEN_VARS, pickD1PermissionGroup, parseSetupArgs, getExistingValues,
  getVaultSnapshot, setEnvLocal, newTfe, promptHidden, runSetup, mintD1ExportToken, findD1WritePermissionGroup, createOpItem,
} from "../deploy/setup.mjs";

const EXPORT_PRD_ITEM = EXPORT_TOKEN_ITEMS.prd;
const EXPORT_STG_ITEM = EXPORT_TOKEN_ITEMS.stg;

// Offline harness: a fake `op`/`gh` exec and a fake Cloudflare fetch.
// ZERO live op calls happen here; every exec branch is simulated.
function opError(stderr) {
  const e = new Error("op failed");
  e.stderr = stderr; e.stdout = "";
  return e;
}

function makeHarness({ snapshot = [], archiveSnapshot = null, getValues = {}, archiveIds = {}, listMode = "ok", values = {}, envFileContent = null, secretList = [], saToken = "SA-TOKEN-SECRET", verify = null, permissionGroups = [
  { id: "workers-scripts-edit-fake", name: "Workers Scripts Edit", scopes: ["com.cloudflare.api.account"] },
  { id: "d1-metadata-read-fake", name: "D1 Metadata Read", scopes: ["com.cloudflare.api.account"] },
  { id: "d1-read-fake", name: "D1 Read", scopes: ["com.cloudflare.api.account"] },
  { id: "d1-write-fake", name: "D1 Write", scopes: ["com.cloudflare.api.account"] },
] } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "setup-test-"));
  const envFile = join(dir, ".env");
  if (envFileContent !== null) writeFileSync(envFile, envFileContent, "utf8");
  const calls = [];
  const apiCalls = [];
  const timeline = [];
  const createdItems = [];
  const opRunRefs = [];
  const ghSecrets = [];
  const exec = (cmd, args, opts = {}) => {
    calls.push({ cmd, args: [...args], input: opts.input, line: [cmd, ...args].join(" ") });
    timeline.push(`exec ${[cmd, ...args].join(" ")}`);
    if (cmd === "op" && args[0] === "item" && args[1] === "list") {
      if (listMode === "duplicate") throw opError(`More than one vault matches ${args[3]}`);
      if (listMode === "auth") throw opError("RequestDelegatedSession: account is not signed in (locked)");
      if (listMode === "notfound") throw opError(`${args[3]} isn't a vault: vault not found`);
      if (args.includes("--include-archive") && archiveSnapshot !== null) return JSON.stringify(archiveSnapshot);
      return JSON.stringify(snapshot);
    }
    if (cmd === "op" && args[0] === "item" && args[1] === "get") {
      const id = args[2];
      const found = [...snapshot, ...(archiveSnapshot || [])].find((it) => it && typeof it === "object" && it.id === id);
      const title = found?.title || "";
      const fields = Object.entries(getValues)
        .filter(([key]) => title && key.startsWith(`${title}/`))
        .map(([key, value]) => { const fieldId = key.slice(title.length + 1); return { id: fieldId, label: fieldId, type: "CONCEALED", value }; });
      return JSON.stringify({ id, title, fields });
    }
    if (cmd === "op" && args[0] === "item" && args[1] === "delete") {
      if (args.includes("--archive")) {
        const title = args[2];
        const snapItem = snapshot.find((it) => it && typeof it === "object" && it.title === title);
        return JSON.stringify({ id: archiveIds[title] || snapItem?.id || `${title}-archived-id`, title });
      }
      return "";
    }
    if (cmd === "op" && args[0] === "vault" && args[1] === "create") return "";
    if (cmd === "op" && args[0] === "item" && args[1] === "create") {
      const tp = args[args.indexOf("--template") + 1];
      const bytes = readFileSync(tp);
      createdItems.push({ template: tp, bytes, item: JSON.parse(bytes.toString("utf8")) });
      return "CREATED";
    }
    if (cmd === "op" && args[0] === "run") {
      const ef = args[args.indexOf("--env-file") + 1];
      const bytes = readFileSync(ef);
      const lines = bytes.toString("utf8").split(/\r?\n/).filter(Boolean);
      opRunRefs.push({ file: ef, bytes, lines, args: [...args] });
      const resolved = {};
      for (const line of lines) {
        const [, ref] = line.split("=", 2);
        const m = ref.match(/^op:\/\/[^/]+\/([^/]+)\/(.+)$/);
        const value = m ? values[`${m[1]}/${m[2]}`] : undefined;
        if (value === undefined || value === "") throw opError(`op run: could not resolve ${line.split("=")[0]}`);
        resolved[line.split("=")[0]] = value;
      }
      return JSON.stringify({
        token: resolved.BOOTSTRAP_TOKEN ?? null, hostname: resolved.BOOTSTRAP_HOSTNAME ?? null,
        emails: resolved.BOOTSTRAP_EMAILS ?? null, tfe: resolved.BOOTSTRAP_TFE ?? null,
      });
    }
    if (cmd === "op" && args[0] === "service-account") return `${saToken}\n`;
    if (cmd === "gh" && args[0] === "repo") return "owner/repo\n";
    if (cmd === "gh" && args[0] === "secret" && args[1] === "set") {
      ghSecrets.push({ name: args[2], repo: args[args.indexOf("-R") + 1], input: opts.input, args: [...args] });
      return "";
    }
    if (cmd === "gh" && args[0] === "secret" && args[1] === "list") return secretList.join("\n");
    return "";
  };
  const fetchFn = async (url, init = {}) => {
    const u = String(url);
    const method = init.method || "GET";
    const body = init.body ? JSON.parse(String(init.body)) : undefined;
    apiCalls.push({ url: u, method, body });
    timeline.push(`fetch ${method} ${u} ${body?.name || ""}`);
    const ok = (result) => new Response(JSON.stringify({ success: true, result }), { status: 200 });
    if (u.includes("/zones?name=")) return ok(u.endsWith("=example.com") ? [{ id: "zone-id", name: "example.com", account: { id: "acct" } }] : []);
    if (u.includes("/tokens/permission_groups")) return ok(permissionGroups);
    if (u.includes("/tokens/verify")) return ok(verify ?? { id: "tid", status: "active", not_before: "2026-01-02T00:00:00Z", expires_on: "2027-01-02T00:00:00Z" });
    if (method === "POST" && /\/accounts\/[^/]+\/tokens$/.test(u)) {
      const envSuffix = String(body?.name || "").endsWith("-stg") ? "stg" : "prd";
      return ok({ id: `export-token-${envSuffix}-id`, name: body?.name, status: "active", value: `fake-export-token-${envSuffix}`, created_on: "2026-01-02T03:04:05Z" });
    }
    throw new Error(`unexpected fetch ${u}`);
  };
  const logs = [];
  const cleanup = () => rmSync(dir, { recursive: true, force: true });
  return { dir, envFile, calls, apiCalls, timeline, createdItems, opRunRefs, ghSecrets, exec, fetchFn, logs, cleanup, log: (m) => logs.push(String(m)) };
}

function makePrompt(answers = {}, hiddenValue = "CF-TOKEN-SECRET") {
  const calls = [];
  const prompt = async (msg, kind) => {
    calls.push({ msg, kind });
    if (kind === "hidden") return hiddenValue;
    if (msg.includes("hostname")) return answers.hostname ?? "dashboard.example.com";
    if (msg.includes("email")) return answers.emails ?? "a@example.com";
    if (msg.includes("Where")) return answers.source ?? "1password";
    return answers.default ?? "";
  };
  return { prompt, calls };
}

const deps = (h, extra = {}) => ({ env: {}, exec: h.exec, fetchFn: h.fetchFn, log: h.log, envFile: h.envFile, tmpDir: h.dir, ...extra });
const hasBom = (bytes) => bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf;

test("parseSetupArgs: flags in both forms, mise usage_* and plain env fallbacks, guest opt-in only", () => {
  const a = parseSetupArgs(["--source=env", "--target-vault", "v1", "--hostname", "dashboard.example.com", "--emails", "a@example.com,b@example.com", "--guest-local", "guest", "--keep-service-account", "--repo", "owner/repo", "--dry-run"], {});
  assert.equal(a.source, "env");
  assert.equal(a.vault, "v1"); assert.equal(a.targetVault, "v1");
  assert.equal(a.hostname, "dashboard.example.com");
  assert.equal(a.emails, "a@example.com,b@example.com");
  assert.equal(a.guestLocal, "guest");
  assert.equal(a.keepServiceAccount, true);
  assert.equal(a.repo, "owner/repo");
  assert.equal(a.dryRun, true);

  const b = parseSetupArgs([], { usage_source: "1password", usage_vault: "v2", usage_hostname: "dashboard.example.com", usage_emails: "a@example.com", usage_guest_local: "", usage_keep_service_account: "false", OP_VAULT_BOOTSTRAP: "ignored" });
  assert.equal(b.source, "1password");
  assert.equal(b.vault, "v2");
  assert.equal(b.guestLocal, undefined, "an empty guest-local adds nothing");
  assert.equal(b.keepServiceAccount, false);

  const c = parseSetupArgs(["--vault=vx"], { SOURCE: "env", CLOUDFLARE_HOSTNAME: "h.example.com" });
  assert.equal(c.vault, "vx");
  assert.equal(c.source, "env");
  assert.equal(c.hostname, "h.example.com");
  assert.equal(parseSetupArgs([], {}).vault, "ai-job-search-bootstrap");
  assert.throws(() => parseSetupArgs(["--source"], {}), /needs a value/);
  assert.throws(() => parseSetupArgs(["--nope"], {}), /Unknown argument/);
});

test("newTfe: one-line JSON with a 48-byte passphrase; setEnvLocal sets and removes without a BOM", () => {
  const tfe = JSON.parse(newTfe());
  assert.equal(Buffer.from(tfe.key_provider.pbkdf2.main.passphrase, "base64").length, 48);
  assert.equal(tfe.method.aes_gcm.main.keys, "key_provider.pbkdf2.main");
  assert.equal(tfe.state.enforced, true);
  assert.notEqual(newTfe(), newTfe());

  const h = makeHarness({ envFileContent: "A=1\nB=2\n" });
  try {
    setEnvLocal("B", "22", { envFile: h.envFile });
    setEnvLocal("C", null, { envFile: h.envFile });
    const bytes = readFileSync(h.envFile);
    assert.equal(hasBom(bytes), false);
    assert.equal(bytes.toString("utf8"), "A=1\nB=22\n");
    const logs = [];
    setEnvLocal("B", null, { envFile: h.envFile, dryRun: true, log: (m) => logs.push(m) });
    assert.match(logs[0], /DRY-RUN: remove B/);
    assert.equal(readFileSync(h.envFile, "utf8"), "A=1\nB=22\n", "dry-run writes nothing");
  } finally { h.cleanup(); }
});

test("promptHidden: masks input (raw mode on a TTY), never echoes the secret, injectable streams work", async () => {
  const input = new PassThrough();
  const rawCalls = [];
  input.isTTY = true;
  input.setRawMode = (v) => rawCalls.push(v);
  let out = "";
  const pending = promptHidden("Cloudflare API token:", { input, output: { write: (s) => { out += s; } } });
  input.write("sec");
  input.write("ret-token\r\n");
  const value = await pending;
  assert.equal(value, "secret-token");
  assert.deepEqual(rawCalls, [true, false]);
  assert.match(out, /Cloudflare API token:/);
  assert.ok(!out.includes("secret-token"), "the secret is never written to output");

  const plain = await promptHidden("Token", { input: Readable.from(["abc\n"]), output: { write: () => {} } });
  assert.equal(plain, "abc");
});

test("--dry-run: no exec, no fetch, no prompt for secrets, nothing written", async () => {
  const h = makeHarness();
  try {
    const r = await runSetup(deps(h, {
      argv: ["--source", "1password", "--vault", "ai-job-search-bootstrap", "--hostname", "dashboard.example.com", "--emails", "a@example.com,b@example.com", "--dry-run", "--keep-service-account"],
      exec: () => { throw new Error("exec must not be called in dry-run"); },
      fetchFn: async () => { throw new Error("fetch must not be called in dry-run"); },
      prompt: async () => { throw new Error("prompt must not be called in dry-run"); },
    }));
    assert.equal(r.dryRun, true);
    assert.equal(r.source, "1password");
    assert.equal(r.vault, "ai-job-search-bootstrap");
    assert.ok(h.logs.some((m) => m.startsWith("DRY-RUN:")));
    assert.equal(existsSync(h.envFile), false);
  } finally { h.cleanup(); }
});

test("fresh 1password setup: snapshot decides existence, items via --template, secrets only on stdin", async () => {
  const h = makeHarness({ snapshot: [] }); // vault exists (exit 0, empty), unique
  try {
    const { prompt, calls: promptCalls } = makePrompt();
    const r = await runSetup(deps(h, {
      argv: ["--source", "1password", "--vault", "ai-job-search-bootstrap", "--hostname", "dashboard.example.com", "--emails", "a@example.com,b@example.com", "--repo", "owner/repo"],
      prompt,
    }));
    assert.equal(r.tokenFromItem, false);
    assert.ok(!h.calls.some((c) => c.line.startsWith("op vault create")), "exit 0 snapshot: never creates a duplicate vault");
    assert.ok(!h.calls.some((c) => c.line.includes("item get")), "no per-item get calls");
    assert.deepEqual(h.createdItems.map((c) => c.item.title), [TFE_ITEM, TOKEN_ITEM, SETTINGS_ITEM, EXPORT_PRD_ITEM, EXPORT_STG_ITEM]);
    for (const c of h.createdItems) {
      assert.equal(hasBom(c.bytes), false, "template files are BOM-free");
      assert.equal(existsSync(c.template), false, "template files are deleted");
    }
    const tfeItem = h.createdItems[0].item;
    assert.equal(tfeItem.category, "PASSWORD");
    const tfeValue = tfeItem.fields.find((f) => f.id === "password").value;
    JSON.parse(tfeValue);
    const tokenItem = h.createdItems.find((c) => c.item.title === TOKEN_ITEM).item;
    assert.equal(tokenItem.category, "API_CREDENTIAL");
    assert.deepEqual(Object.fromEntries(tokenItem.fields.map((f) => [f.id, f.value])), {
      credential: "CF-TOKEN-SECRET", hostname: "api.cloudflare.com", validFrom: "2026-01-02", expires: "2027-01-02",
    });
    const settingsItem = h.createdItems.find((c) => c.item.title === SETTINGS_ITEM).item;
    assert.deepEqual(Object.fromEntries(settingsItem.fields.map((f) => [f.id, f.value])), {
      hostname: "dashboard.example.com", allowed_emails: "a@example.com,b@example.com",
    });
    // Service account token reaches gh on stdin only.
    const sa = h.ghSecrets.find((s) => s.name === "OP_SERVICE_ACCOUNT_TOKEN");
    assert.equal(sa.input, "SA-TOKEN-SECRET");
    assert.ok(!sa.args.join(" ").includes("SA-TOKEN-SECRET"));
    assert.ok(h.calls.some((c) => c.line === "gh variable set OP_VAULT_BOOTSTRAP -R owner/repo --body ai-job-search-bootstrap"));
    const envText = readFileSync(h.envFile, "utf8");
    assert.match(envText, /^OP_VAULT_BOOTSTRAP=ai-job-search-bootstrap$/m);
    assert.doesNotMatch(envText, /CLOUDFLARE_API_TOKEN|TF_ENCRYPTION/);
    assert.ok(promptCalls.some((c) => c.kind === "hidden"));
    const joined = h.logs.join("\n");
    for (const secret of ["CF-TOKEN-SECRET", "SA-TOKEN-SECRET", tfeValue, "fake-export-token-prd", "fake-export-token-stg"]) assert.ok(!joined.includes(secret), "secrets are never logged");
    assert.ok(!joined.includes("CREATED"), "op create stdout is never printed");
  } finally { h.cleanup(); }
});

test("re-run with a missing settings item: token read from its item, dates refreshed, settings recreated", async () => {
  const h = makeHarness({
    snapshot: [
      { title: TOKEN_ITEM, id: "1", category: "API_CREDENTIAL" },
      { title: TFE_ITEM, id: "2", category: "PASSWORD" },
    ],
    values: { [`${TOKEN_ITEM}/credential`]: "ITEM-TOKEN" },
  });
  try {
    const { prompt, calls: promptCalls } = makePrompt();
    const r = await runSetup(deps(h, {
      argv: ["--source", "1password", "--vault", "ai-job-search-bootstrap", "--hostname", "dashboard.example.com", "--emails", "a@example.com", "--repo", "owner/repo", "--keep-service-account"],
      prompt,
    }));
    assert.equal(r.tokenFromItem, true);
    assert.ok(!promptCalls.some((c) => c.kind === "hidden"), "the token is not re-prompted");
    assert.equal(h.opRunRefs.length, 1);
    assert.deepEqual(h.opRunRefs[0].lines, [`BOOTSTRAP_TOKEN=op://ai-job-search-bootstrap/${TOKEN_ITEM}/credential`]);
    assert.ok(!h.opRunRefs[0].lines.join(" ").includes("BOOTSTRAP_TFE"), "TF_ENCRYPTION is never read when its item exists");
    assert.deepEqual(h.createdItems.map((c) => c.item.title), [SETTINGS_ITEM, EXPORT_PRD_ITEM, EXPORT_STG_ITEM], "token and tfe items are kept");
    assert.ok(h.calls.some((c) => c.line.startsWith(`op item edit ${TOKEN_ITEM}`) && c.line.includes("validFrom=2026-01-02") && c.line.includes("expires=2027-01-02")));
  } finally { h.cleanup(); }
});

test("re-run with an unchanged settings item: kept untouched, other steps still run", async () => {
  const h = makeHarness({
    snapshot: [
      { title: TOKEN_ITEM, id: "1", category: "API_CREDENTIAL" },
      { title: TFE_ITEM, id: "2", category: "PASSWORD" },
      { title: SETTINGS_ITEM, id: "3", category: "SECURE_NOTE" },
    ],
    values: {
      [`${TOKEN_ITEM}/credential`]: "ITEM-TOKEN",
      [`${SETTINGS_ITEM}/hostname`]: "dashboard.example.com",
      [`${SETTINGS_ITEM}/allowed_emails`]: "a@example.com",
    },
  });
  try {
    const { prompt, calls: promptCalls } = makePrompt();
    const r = await runSetup(deps(h, {
      argv: ["--source", "1password", "--vault", "ai-job-search-bootstrap", "--hostname", "dashboard.example.com", "--emails", "a@example.com", "--repo", "owner/repo", "--keep-service-account"],
      prompt,
    }));
    assert.equal(r.tokenFromItem, true);
    assert.ok(!promptCalls.some((c) => c.kind === "hidden"), "the token is not re-prompted");
    assert.equal(h.opRunRefs.length, 1);
    assert.equal(h.opRunRefs[0].lines.length, 3, "token plus settings hostname/emails are read in one batch");
    assert.ok(!h.calls.some((c) => c.line.includes("op item delete") && c.line.includes(SETTINGS_ITEM)), "the unchanged settings item is not archived");
    assert.ok(!h.createdItems.some((c) => c.item.title === SETTINGS_ITEM), "the unchanged settings item is not recreated");
    const keepLine = h.logs.find((m) => m.includes(SETTINGS_ITEM) && /Keeping/.test(m));
    assert.ok(keepLine, "keeping the settings item is logged");
    assert.ok(!keepLine.includes("dashboard.example.com") && !keepLine.includes("a@example.com"), "the keep line carries no values");
    assert.ok(!h.createdItems.some((c) => c.item.title === TOKEN_ITEM || c.item.title === TFE_ITEM), "token and tfe items are kept");
    assert.deepEqual(h.createdItems.map((c) => c.item.title), [EXPORT_PRD_ITEM, EXPORT_STG_ITEM], "export tokens are still minted and created");
  } finally { h.cleanup(); }
});

test("re-run with an unchanged settings item and every value supplied: settings are still read and the item kept", async () => {
  const h = makeHarness({
    snapshot: [
      { title: TOKEN_ITEM, id: "1", category: "API_CREDENTIAL" },
      { title: TFE_ITEM, id: "2", category: "PASSWORD" },
      { title: SETTINGS_ITEM, id: "3", category: "SECURE_NOTE" },
    ],
    values: {
      [`${SETTINGS_ITEM}/hostname`]: "dashboard.example.com",
      [`${SETTINGS_ITEM}/allowed_emails`]: "a@example.com",
    },
  });
  try {
    const r = await runSetup(deps(h, {
      argv: ["--source", "1password", "--vault", "ai-job-search-bootstrap", "--hostname", "dashboard.example.com", "--emails", "a@example.com", "--repo", "owner/repo", "--keep-service-account"],
      env: { CLOUDFLARE_API_TOKEN: "tok" },
    }));
    assert.equal(r.tokenFromItem, false);
    assert.equal(h.opRunRefs.length, 1);
    assert.equal(h.opRunRefs[0].lines.length, 2, "only the settings fields are read when the token is supplied");
    assert.ok(h.opRunRefs[0].lines.every((line) => !line.startsWith("BOOTSTRAP_TOKEN=")), "the supplied token is not read back from its item");
    assert.ok(!h.calls.some((c) => c.line.includes("op item delete") && c.line.includes(SETTINGS_ITEM)), "the unchanged settings item is not archived");
    assert.ok(!h.createdItems.some((c) => c.item.title === SETTINGS_ITEM), "the unchanged settings item is not recreated");
    assert.deepEqual(h.createdItems.map((c) => c.item.title), [TOKEN_ITEM, EXPORT_PRD_ITEM, EXPORT_STG_ITEM], "the supplied-token and export-token steps still run");
  } finally { h.cleanup(); }
});

test("re-run with a changed settings hostname: settings item is archived and recreated once", async () => {
  const h = makeHarness({
    snapshot: [
      { title: TOKEN_ITEM, id: "1", category: "API_CREDENTIAL" },
      { title: TFE_ITEM, id: "2", category: "PASSWORD" },
      { title: SETTINGS_ITEM, id: "3", category: "SECURE_NOTE" },
    ],
    values: {
      [`${TOKEN_ITEM}/credential`]: "ITEM-TOKEN",
      [`${SETTINGS_ITEM}/hostname`]: "dashboard.example.com",
      [`${SETTINGS_ITEM}/allowed_emails`]: "a@example.com",
    },
  });
  try {
    const { prompt } = makePrompt();
    const r = await runSetup(deps(h, {
      argv: ["--source", "1password", "--vault", "ai-job-search-bootstrap", "--hostname", "other.example.com", "--emails", "a@example.com", "--repo", "owner/repo", "--keep-service-account"],
      prompt,
    }));
    assert.equal(r.tokenFromItem, true);
    assert.equal(h.calls.filter((c) => c.line.includes("op item delete") && c.line.includes(SETTINGS_ITEM)).length, 1, "the changed settings item is archived exactly once");
    const recreated = h.createdItems.filter((c) => c.item.title === SETTINGS_ITEM);
    assert.equal(recreated.length, 1, "the changed settings item is recreated exactly once");
    assert.deepEqual(Object.fromEntries(recreated[0].item.fields.map((f) => [f.id, f.value])), {
      hostname: "other.example.com", allowed_emails: "a@example.com",
    });
    assert.ok(!h.logs.some((m) => m.includes(SETTINGS_ITEM) && /Keeping/.test(m)), "a changed settings item is not reported as kept");
  } finally { h.cleanup(); }
});

test("changed settings item: the just-archived copy is deleted by the id from the archive output, after create", async () => {
  const h = makeHarness({
    snapshot: [
      { title: TOKEN_ITEM, id: "1", category: "API_CREDENTIAL" },
      { title: TFE_ITEM, id: "2", category: "PASSWORD" },
      { title: SETTINGS_ITEM, category: "SECURE_NOTE" },
    ],
    archiveIds: { [SETTINGS_ITEM]: "archived-settings-fake-id" },
    values: {
      [`${TOKEN_ITEM}/credential`]: "ITEM-TOKEN",
      [`${SETTINGS_ITEM}/hostname`]: "dashboard.example.com",
      [`${SETTINGS_ITEM}/allowed_emails`]: "a@example.com",
    },
  });
  try {
    const { prompt } = makePrompt();
    await runSetup(deps(h, {
      argv: ["--source", "1password", "--vault", "ai-job-search-bootstrap", "--hostname", "other.example.com", "--emails", "a@example.com", "--repo", "owner/repo", "--keep-service-account"],
      prompt,
    }));
    const recreated = h.createdItems.filter((c) => c.item.title === SETTINGS_ITEM);
    assert.equal(recreated.length, 1, "the changed settings item is recreated once");
    assert.equal(recreated[0].item.fields.find((f) => f.id === "hostname").value, "other.example.com");
    const cleanupLine = "op item delete archived-settings-fake-id --vault ai-job-search-bootstrap";
    assert.equal(h.calls.filter((c) => c.line === cleanupLine).length, 1, "the archived copy is deleted by the id carried in the archive output");
    const createIdx = h.timeline.findIndex((t) => t.startsWith("exec op item create"));
    const cleanupIdx = h.timeline.findIndex((t) => t === `exec ${cleanupLine}`);
    assert.ok(createIdx >= 0 && cleanupIdx > createIdx, "cleanup runs only after the new settings item exists");
    assert.ok(!h.logs.some((m) => /warning:/.test(m)), "successful cleanup logs no warning");
    assert.deepEqual(h.createdItems.map((c) => c.item.title), [SETTINGS_ITEM, EXPORT_PRD_ITEM, EXPORT_STG_ITEM], "the rest of setup still runs");
  } finally { h.cleanup(); }
});

test("settings read falls back to UUID get when title refs fail; unchanged item kept, archived duplicate deleted", async () => {
  const activeSettings = { title: SETTINGS_ITEM, id: "settings-active-fake-id", category: "SECURE_NOTE" };
  const h = makeHarness({
    snapshot: [
      { title: TOKEN_ITEM, id: "1", category: "API_CREDENTIAL" },
      { title: TFE_ITEM, id: "2", category: "PASSWORD" },
      activeSettings,
    ],
    archiveSnapshot: [
      { title: TOKEN_ITEM, id: "1", category: "API_CREDENTIAL" },
      { title: TFE_ITEM, id: "2", category: "PASSWORD" },
      activeSettings,
      { title: SETTINGS_ITEM, id: "settings-archived-fake-id", category: "SECURE_NOTE", archived: true },
    ],
    values: { [`${TOKEN_ITEM}/credential`]: "ITEM-TOKEN" },
    getValues: {
      [`${SETTINGS_ITEM}/hostname`]: "dashboard.example.com",
      [`${SETTINGS_ITEM}/allowed_emails`]: "a@example.com",
    },
  });
  try {
    const { prompt } = makePrompt();
    const r = await runSetup(deps(h, {
      argv: ["--source", "1password", "--vault", "ai-job-search-bootstrap", "--hostname", "dashboard.example.com", "--emails", "a@example.com", "--repo", "owner/repo", "--keep-service-account"],
      prompt,
    }));
    assert.equal(r.tokenFromItem, true, "the token-only retry still recovers the token when the settings refs fail");
    assert.equal(h.opRunRefs.length, 2, "the title-based batch plus the token-only retry both ran");
    const getCall = h.calls.find((c) => c.line.startsWith("op item get settings-active-fake-id"));
    assert.ok(getCall, "settings are read by snapshot UUID when title resolution fails");
    assert.ok(getCall.args.includes("--vault") && getCall.args.includes("--reveal"), "the concealed settings fields are revealed to stdout capture only");
    assert.ok(!h.createdItems.some((c) => c.item.title === SETTINGS_ITEM), "the unchanged settings item is kept, not recreated");
    assert.ok(!h.calls.some((c) => c.line.includes(SETTINGS_ITEM) && c.line.includes("--archive")), "the settings item is not archived");
    assert.equal(h.calls.filter((c) => c.line === "op item delete settings-archived-fake-id --vault ai-job-search-bootstrap").length, 1, "the pre-existing archived duplicate is deleted by UUID");
    assert.ok(!h.calls.some((c) => c.line.includes("op item delete settings-active-fake-id")), "the active settings item is never deleted");
    const joined = h.logs.join("\n");
    assert.ok(!joined.includes("dashboard.example.com") && !joined.includes("a@example.com"), "settings values are never logged");
    assert.ok(!h.logs.some((m) => /warning:/.test(m)), "successful cleanup logs no warning");
    assert.deepEqual(h.createdItems.map((c) => c.item.title), [EXPORT_PRD_ITEM, EXPORT_STG_ITEM], "export tokens are still minted and created");
  } finally { h.cleanup(); }
});

test("token dates: a past not_before with expires_on sets both validFrom and expires", async () => {
  const h = makeHarness({
    snapshot: [
      { title: TOKEN_ITEM, id: "1", category: "API_CREDENTIAL" },
      { title: TFE_ITEM, id: "2", category: "PASSWORD" },
    ],
    values: { [`${TOKEN_ITEM}/credential`]: "ITEM-TOKEN" },
    verify: { id: "tid", status: "active", not_before: "2025-06-15T00:00:00Z", expires_on: "2028-06-15T00:00:00Z" },
  });
  try {
    const { prompt } = makePrompt();
    const r = await runSetup(deps(h, {
      argv: ["--source", "1password", "--vault", "ai-job-search-bootstrap", "--hostname", "dashboard.example.com", "--emails", "a@example.com", "--repo", "owner/repo", "--keep-service-account"],
      prompt,
    }));
    assert.equal(r.tokenFromItem, true);
    const edit = h.calls.find((c) => c.line.startsWith(`op item edit ${TOKEN_ITEM}`));
    assert.ok(edit, "the token item dates are refreshed");
    assert.ok(edit.line.includes("validFrom=2025-06-15"), `past not_before is kept as validFrom: ${edit.line}`);
    assert.ok(edit.line.includes("expires=2028-06-15"), `expires_on is kept as expires: ${edit.line}`);
  } finally { h.cleanup(); }
});

test("token dates: re-run with no not_before and no expires_on skips op item edit entirely", async () => {
  const h = makeHarness({
    snapshot: [
      { title: TOKEN_ITEM, id: "1", category: "API_CREDENTIAL" },
      { title: TFE_ITEM, id: "2", category: "PASSWORD" },
    ],
    values: { [`${TOKEN_ITEM}/credential`]: "ITEM-TOKEN" },
    verify: { id: "tid", status: "active" },
  });
  try {
    const { prompt } = makePrompt();
    const r = await runSetup(deps(h, {
      argv: ["--source", "1password", "--vault", "ai-job-search-bootstrap", "--hostname", "dashboard.example.com", "--emails", "a@example.com", "--repo", "owner/repo", "--keep-service-account"],
      prompt,
    }));
    assert.equal(r.tokenFromItem, true);
    assert.ok(!h.calls.some((c) => c.line.startsWith(`op item edit ${TOKEN_ITEM}`)), "no dates returned: the token item is not edited, so any manually-set valid from date is preserved");
    assert.deepEqual(h.createdItems.map((c) => c.item.title), [SETTINGS_ITEM, EXPORT_PRD_ITEM, EXPORT_STG_ITEM], "the rest of setup still runs");
  } finally { h.cleanup(); }
});

test("token dates: new token item with no not_before omits the validFrom field", async () => {
  const h = makeHarness({
    snapshot: [],
    verify: { id: "tid", status: "active", expires_on: "2027-01-02T00:00:00Z" },
  });
  try {
    const { prompt } = makePrompt();
    const r = await runSetup(deps(h, {
      argv: ["--source", "1password", "--vault", "ai-job-search-bootstrap", "--hostname", "dashboard.example.com", "--emails", "a@example.com", "--repo", "owner/repo", "--keep-service-account"],
      prompt,
    }));
    assert.equal(r.tokenFromItem, false);
    const tokenItem = h.createdItems.find((c) => c.item.title === TOKEN_ITEM);
    assert.ok(tokenItem, "the token item is created");
    assert.ok(!tokenItem.item.fields.some((f) => f.id === "validFrom"), "no not_before: no fabricated validFrom field");
    assert.deepEqual(Object.fromEntries(tokenItem.item.fields.map((f) => [f.id, f.value])), {
      credential: "CF-TOKEN-SECRET", hostname: "api.cloudflare.com", expires: "2027-01-02",
    });
  } finally { h.cleanup(); }
});

test("duplicate vault and auth errors fail fast with stderr and never create a vault", async () => {
  for (const [listMode, pattern] of [["duplicate", /More than one vault matches/], ["auth", /RequestDelegatedSession/]]) {
    const h = makeHarness({ listMode });
    try {
      await assert.rejects(runSetup(deps(h, {
        argv: ["--source", "1password", "--vault", "ai-job-search-bootstrap", "--hostname", "dashboard.example.com", "--emails", "a@example.com", "--repo", "owner/repo"],
      })), pattern);
      assert.ok(!h.calls.some((c) => c.line.startsWith("op vault create")));
      assert.equal(h.createdItems.length, 0);
    } finally { h.cleanup(); }
  }
});

test("genuine vault-not-found creates the vault exactly once; getVaultSnapshot honours createIfMissing=false", async () => {
  const h = makeHarness({ listMode: "notfound" });
  try {
    assert.deepEqual(getVaultSnapshot("ai-job-search-bootstrap", { exec: h.exec, createIfMissing: false }), []);
    assert.ok(!h.calls.some((c) => c.line.startsWith("op vault create")));
    await runSetup(deps(h, {
      argv: ["--source", "1password", "--vault", "ai-job-search-bootstrap", "--hostname", "dashboard.example.com", "--emails", "a@example.com", "--repo", "owner/repo", "--keep-service-account"],
      env: { CLOUDFLARE_API_TOKEN: "tok" },
    }));
    assert.equal(h.calls.filter((c) => c.line === "op vault create ai-job-search-bootstrap").length, 1);
  } finally { h.cleanup(); }
});

test("getExistingValues: 0 refs skips op run entirely; env-mode legacy tf_encryption carries over", () => {
  const h = makeHarness({ values: { [`${LEGACY_ITEM_NAME}/tf_encryption`]: "LEGACY-TFE" } });
  try {
    const none = getExistingValues({ vault: "v", items: [], exec: h.exec, source: "env", tmpDir: h.dir, needToken: true, needTfe: true });
    assert.deepEqual(none, { token: null, hostname: null, emails: null, tfe: null });
    assert.equal(h.opRunRefs.length, 0, "no op run when nothing is stored");

    const carried = getExistingValues({ vault: "v", items: [{ title: "ai-job-search" }], exec: h.exec, source: "env", tmpDir: h.dir, needTfe: true });
    assert.equal(carried.tfe, "LEGACY-TFE");
    assert.match(h.opRunRefs[0].lines.join("\n"), /ai-job-search\/tf_encryption/);
    assert.equal(hasBom(h.opRunRefs[0].bytes), false);
    assert.equal(existsSync(h.opRunRefs[0].file), false, "the temp env file is deleted");
    // The inner op run must disable masking or concealed fields come back as
    // the literal "<concealed by 1Password>" placeholder instead of the value.
    assert.deepEqual(h.opRunRefs[0].args.slice(0, 2), ["run", "--no-masking"]);
    assert.ok(h.opRunRefs[0].args.includes("--env-file"));
    assert.equal(h.opRunRefs[0].args[h.opRunRefs[0].args.indexOf("--") + 1], process.execPath);
  } finally { h.cleanup(); }
});
const LEGACY_ITEM_NAME = "ai-job-search";

test("getExistingValues: a masked '<concealed by 1Password>' stdout value is treated as missing, never returned", () => {
  const h = makeHarness();
  try {
    const seen = [];
    const exec = (cmd, args) => {
      seen.push([cmd, ...args]);
      // Simulate an `op run` that masked concealed fields on stdout.
      return JSON.stringify({
        token: "<concealed by 1Password>",
        hostname: "dashboard.example.com",
        emails: "prefix-<concealed by 1Password>-suffix",
        tfe: "<concealed by 1Password>",
      });
    };
    const out = getExistingValues({
      vault: "v",
      items: [{ title: TOKEN_ITEM }, { title: SETTINGS_ITEM }, { title: TFE_ITEM }],
      exec, source: "env", tmpDir: h.dir,
      needToken: true, needHostname: true, needEmails: true, needTfe: true,
    });
    assert.deepEqual(seen[0].slice(0, 3), ["op", "run", "--no-masking"]);
    assert.equal(seen[0][seen[0].indexOf("--") + 1], process.execPath);
    assert.equal(out.token, null, "the masked token placeholder is never passed on as a credential");
    assert.equal(out.emails, null, "a value merely containing the placeholder is also rejected");
    assert.equal(out.tfe, null);
    assert.equal(out.hostname, "dashboard.example.com", "unmasked values still come through");
  } finally { h.cleanup(); }
});

test("empty allowed_emails: multi-ref batch fails, token-only retry recovers the token, emails are prompted", async () => {
  const h = makeHarness({
    snapshot: [
      { title: TOKEN_ITEM, id: "1", category: "API_CREDENTIAL" },
      { title: SETTINGS_ITEM, id: "2", category: "SECURE_NOTE" },
      { title: TFE_ITEM, id: "3", category: "PASSWORD" },
    ],
    values: {
      [`${TOKEN_ITEM}/credential`]: "ITEM-TOKEN",
      [`${SETTINGS_ITEM}/hostname`]: "dashboard.example.com",
      [`${SETTINGS_ITEM}/allowed_emails`]: "",
    },
  });
  try {
    const { prompt, calls: promptCalls } = makePrompt({ hostname: "dashboard.example.com", emails: "a@example.com" });
    const r = await runSetup(deps(h, {
      argv: ["--source", "1password", "--vault", "ai-job-search-bootstrap", "--repo", "owner/repo", "--keep-service-account"],
      prompt,
    }));
    assert.equal(r.tokenFromItem, true);
    assert.equal(h.opRunRefs.length, 2, "batch plus token-only retry");
    assert.equal(h.opRunRefs[0].lines.length, 3);
    assert.deepEqual(h.opRunRefs[1].lines.length, 1);
    assert.match(h.opRunRefs[1].lines[0], /^BOOTSTRAP_TOKEN=/);
    assert.ok(promptCalls.some((c) => c.msg.includes("email")));
    assert.ok(!promptCalls.some((c) => c.kind === "hidden"));
    const settings = h.createdItems.find((c) => c.item.title === SETTINGS_ITEM);
    assert.equal(settings.item.fields.find((f) => f.id === "allowed_emails").value, "a@example.com");
  } finally { h.cleanup(); }
});

test("comma-separated emails reach gh verbatim; --guest-local is opt-in only", async () => {
  const withGuest = makeHarness({ envFileContent: "TF_ENCRYPTION='existing-tfe'\n" });
  try {
    await runSetup(deps(withGuest, {
      argv: ["--source", "env", "--hostname", "dashboard.example.com", "--emails", "a@example.com,b@example.com", "--guest-local", "guest", "--repo", "owner/repo"],
      env: { CLOUDFLARE_API_TOKEN: "tok" },
    }));
    assert.equal(withGuest.ghSecrets.find((s) => s.name === "CLOUDFLARE_ACCESS_ALLOWED_EMAILS").input, "a@example.com,b@example.com,guest@example.com");
    for (const s of withGuest.ghSecrets) assert.ok(!s.args.join(" ").includes(s.input), "secret values never sit on argv");
  } finally { withGuest.cleanup(); }

  const plain = makeHarness({ envFileContent: "TF_ENCRYPTION='existing-tfe'\n" });
  try {
    await runSetup(deps(plain, {
      argv: ["--source", "env", "--hostname", "dashboard.example.com", "--emails", "a@example.com,b@example.com", "--repo", "owner/repo"],
      env: { CLOUDFLARE_API_TOKEN: "tok" },
    }));
    assert.equal(plain.ghSecrets.find((s) => s.name === "CLOUDFLARE_ACCESS_ALLOWED_EMAILS").input, "a@example.com,b@example.com");
  } finally { plain.cleanup(); }
});

test("switching 1password -> env carries the legacy tf_encryption key into gh and app/.env", async () => {
  const h = makeHarness({
    snapshot: [{ title: "ai-job-search", id: "9", category: "SECURE_NOTE" }],
    values: { "ai-job-search/tf_encryption": "LEGACY-TFE-VALUE" },
  });
  try {
    await runSetup(deps(h, {
      argv: ["--source", "env", "--hostname", "dashboard.example.com", "--emails", "a@example.com", "--repo", "owner/repo"],
      env: { OP_VAULT_BOOTSTRAP: "ai-job-search-bootstrap", CLOUDFLARE_API_TOKEN: "tok" },
    }));
    assert.equal(h.ghSecrets.find((s) => s.name === "TF_ENCRYPTION").input, "LEGACY-TFE-VALUE");
    const envText = readFileSync(h.envFile, "utf8");
    assert.match(envText, /^TF_ENCRYPTION='LEGACY-TFE-VALUE'$/m);
    assert.doesNotMatch(envText, /OP_VAULT_BOOTSTRAP/);
    assert.ok(h.calls.some((c) => c.line === "gh variable delete OP_VAULT_BOOTSTRAP -R owner/repo"));
  } finally { h.cleanup(); }
});

test("switching env -> 1password keeps the existing TF_ENCRYPTION from app/.env in its new item", async () => {
  const h = makeHarness({ snapshot: [], envFileContent: "TF_ENCRYPTION='env-tfe-value'\nCLOUDFLARE_API_TOKEN=old\n" });
  try {
    await runSetup(deps(h, {
      argv: ["--source", "1password", "--vault", "ai-job-search-bootstrap", "--hostname", "dashboard.example.com", "--emails", "a@example.com", "--repo", "owner/repo", "--keep-service-account"],
      env: { CLOUDFLARE_API_TOKEN: "tok" },
    }));
    const tfeItem = h.createdItems.find((c) => c.item.title === TFE_ITEM);
    assert.equal(tfeItem.item.fields.find((f) => f.id === "password").value, "env-tfe-value");
    const envText = readFileSync(h.envFile, "utf8");
    assert.doesNotMatch(envText, /TF_ENCRYPTION|CLOUDFLARE_API_TOKEN/);
    assert.match(envText, /^OP_VAULT_BOOTSTRAP=ai-job-search-bootstrap$/m);
  } finally { h.cleanup(); }
});

test("--token-item adoption renames an API Credential item and reuses its token; bad adoptions are refused", async () => {
  const h = makeHarness({
    snapshot: [{ title: "my-token", id: "item-1", category: "API_CREDENTIAL" }],
    values: { [`${TOKEN_ITEM}/credential`]: "ADOPTED-TOKEN" },
  });
  try {
    const { prompt, calls: promptCalls } = makePrompt();
    const r = await runSetup(deps(h, {
      argv: ["--source", "1password", "--vault", "ai-job-search-bootstrap", "--token-item", "my-token", "--hostname", "dashboard.example.com", "--emails", "a@example.com", "--repo", "owner/repo", "--keep-service-account"],
      prompt,
    }));
    assert.equal(r.tokenFromItem, true);
    assert.ok(h.calls.some((c) => c.line === "op item edit my-token --vault ai-job-search-bootstrap --title ai-job-search-cloudflare-deploy-token"));
    assert.ok(!h.createdItems.some((c) => c.item.title === TOKEN_ITEM), "the adopted item is kept, only its dates refresh");
    assert.ok(!promptCalls.some((c) => c.kind === "hidden"));
  } finally { h.cleanup(); }

  const dup = makeHarness({ snapshot: [{ title: TOKEN_ITEM, id: "1", category: "API_CREDENTIAL" }, { title: "other", id: "2", category: "API_CREDENTIAL" }] });
  try {
    await assert.rejects(runSetup(deps(dup, {
      argv: ["--source", "1password", "--vault", "ai-job-search-bootstrap", "--token-item", "other", "--hostname", "dashboard.example.com", "--emails", "a@example.com", "--repo", "owner/repo"],
    })), /already exists/);
  } finally { dup.cleanup(); }

  const wrongType = makeHarness({ snapshot: [{ title: "login-1", id: "3", category: "LOGIN" }] });
  try {
    await assert.rejects(runSetup(deps(wrongType, {
      argv: ["--source", "1password", "--vault", "ai-job-search-bootstrap", "--token-item", "login-1", "--hostname", "dashboard.example.com", "--emails", "a@example.com", "--repo", "owner/repo"],
    })), /not an API Credential item/);
  } finally { wrongType.cleanup(); }
});

test("pickD1PermissionGroup: D1 Write required (Edit fallback), never a read group, account-scoped only", () => {
  const acct = ["com.cloudflare.api.account"];
  const groups = [
    { id: "workers-scripts-edit-fake", name: "Workers Scripts Edit", scopes: acct },
    { id: "d1-metadata-read-fake", name: "D1 Metadata Read", scopes: acct },
    { id: "d1-read-fake", name: "D1 Read", scopes: acct },
    { id: "d1-write-fake", name: "D1 Write", scopes: acct },
  ];
  assert.equal(pickD1PermissionGroup(groups).id, "d1-write-fake", "D1 Write wins over D1 Metadata Read and D1 Read");
  assert.equal(pickD1PermissionGroup([...groups].reverse()).id, "d1-write-fake", "input order does not matter");
  assert.equal(pickD1PermissionGroup(groups.filter((g) => g.id !== "d1-write-fake").concat([{ id: "d1-edit-fake", name: "D1 Edit", scopes: acct }])).id, "d1-edit-fake", "exact D1 Edit is the fallback when D1 Write is absent");
  assert.equal(pickD1PermissionGroup([
    { id: "d1-write-zone-fake", name: "D1 Write", scopes: ["com.cloudflare.api.account.zone"] },
    { id: "d1-edit-fake", name: "D1 Edit", scopes: acct },
  ]).id, "d1-edit-fake", "non-account-scoped groups are ignored");
  assert.equal(pickD1PermissionGroup([
    { id: "d1-write-zone-fake", name: "D1 Write", scopes: ["com.cloudflare.api.account.zone"] },
  ]), null, "a zone-scoped D1 Write alone is not eligible");
  assert.equal(pickD1PermissionGroup(groups.filter((g) => g.id === "d1-read-fake" || g.id === "d1-metadata-read-fake")), null, "D1 Read / D1 Metadata Read alone must never be picked");
  assert.equal(pickD1PermissionGroup([{ id: "d1-custom-write-fake", name: "Custom D1 Write Access", scopes: acct }]).id, "d1-custom-write-fake", "any D1 group mentioning write/edit is the last tier");
  assert.equal(pickD1PermissionGroup([{ id: "workers-scripts-edit-fake", name: "Workers Scripts Edit", scopes: acct }]), null, "non-D1 groups are ignored");
  assert.equal(pickD1PermissionGroup([]), null);
  assert.equal(pickD1PermissionGroup(undefined), null);
});

const exportTokenPosts = (h) => h.apiCalls.filter((c) => c.method === "POST" && c.url.endsWith("/accounts/acct/tokens"));

test("1password setup with neither export item mints both per-env tokens and creates their items", async () => {
  const h = makeHarness({ snapshot: [] });
  try {
    const { prompt } = makePrompt();
    await runSetup(deps(h, {
      argv: ["--source", "1password", "--vault", "ai-job-search-bootstrap", "--hostname", "dashboard.example.com", "--emails", "a@example.com", "--repo", "owner/repo", "--keep-service-account"],
      prompt,
    }));
    assert.ok(h.apiCalls.some((c) => c.method === "GET" && c.url.includes("/tokens/permission_groups?name=D1%20Write&scope=com.cloudflare.api.account")), "permission groups are discovered first via the name-filtered query");
    assert.equal(h.apiCalls.filter((c) => c.url.includes("/tokens/permission_groups")).length, 1, "permission groups are fetched at most once when minting both prd and stg");
    const posts = exportTokenPosts(h);
    assert.equal(posts.length, 2);
    assert.deepEqual(posts.map((c) => c.body.name), [EXPORT_PRD_ITEM, EXPORT_STG_ITEM]);
    for (const post of posts) {
      assert.deepEqual(post.body.policies, [{
        effect: "allow",
        permission_groups: [{ id: "d1-write-fake" }],
        resources: { "com.cloudflare.api.account.acct": "*" },
      }]);
    }
    for (const [title, value] of [[EXPORT_PRD_ITEM, "fake-export-token-prd"], [EXPORT_STG_ITEM, "fake-export-token-stg"]]) {
      const item = h.createdItems.find((c) => c.item.title === title);
      assert.ok(item, `${title} item is created`);
      assert.equal(item.item.category, "API_CREDENTIAL");
      assert.deepEqual(Object.fromEntries(item.item.fields.map((f) => [f.id, f.value])), {
        credential: value, hostname: "api.cloudflare.com", validFrom: "2026-01-02",
      });
      assert.ok(!h.logs.join("\n").includes(value), "minted values are never logged");
    }
  } finally { h.cleanup(); }
});

test("1password setup with one export item existing mints only the missing env", async () => {
  const h = makeHarness({ snapshot: [{ title: EXPORT_PRD_ITEM, id: "export-prd", category: "API_CREDENTIAL" }] });
  try {
    const { prompt } = makePrompt();
    await runSetup(deps(h, {
      argv: ["--source", "1password", "--vault", "ai-job-search-bootstrap", "--hostname", "dashboard.example.com", "--emails", "a@example.com", "--repo", "owner/repo", "--keep-service-account"],
      prompt,
    }));
    const posts = exportTokenPosts(h);
    assert.equal(posts.length, 1);
    assert.equal(posts[0].body.name, EXPORT_STG_ITEM);
    assert.ok(!h.createdItems.some((c) => c.item.title === EXPORT_PRD_ITEM), "the existing prd item is kept untouched");
    assert.ok(h.createdItems.some((c) => c.item.title === EXPORT_STG_ITEM), "the missing stg item is created");
  } finally { h.cleanup(); }
});

test("1password setup with both export items existing mints nothing", async () => {
  const h = makeHarness({
    snapshot: [
      { title: EXPORT_PRD_ITEM, id: "export-prd", category: "API_CREDENTIAL" },
      { title: EXPORT_STG_ITEM, id: "export-stg", category: "API_CREDENTIAL" },
    ],
  });
  try {
    const { prompt } = makePrompt();
    await runSetup(deps(h, {
      argv: ["--source", "1password", "--vault", "ai-job-search-bootstrap", "--hostname", "dashboard.example.com", "--emails", "a@example.com", "--repo", "owner/repo", "--keep-service-account"],
      prompt,
    }));
    assert.equal(exportTokenPosts(h).length, 0, "no token creation calls");
    assert.ok(!h.apiCalls.some((c) => c.url.includes("/tokens/permission_groups")), "not even a permission-group lookup");
    assert.ok(!h.createdItems.some((c) => c.item.title === EXPORT_PRD_ITEM || c.item.title === EXPORT_STG_ITEM), "existing items are kept");
  } finally { h.cleanup(); }
});

test("env mode mints missing per-env export tokens and sets both GitHub secrets without printing values", async () => {
  const h = makeHarness({ envFileContent: "TF_ENCRYPTION='existing-tfe'\n" });
  try {
    await runSetup(deps(h, {
      argv: ["--source", "env", "--hostname", "dashboard.example.com", "--emails", "a@example.com", "--repo", "owner/repo"],
      env: { CLOUDFLARE_API_TOKEN: "tok" },
    }));
    const posts = exportTokenPosts(h);
    assert.equal(posts.length, 2);
    assert.deepEqual(posts.map((c) => c.body.name), [EXPORT_PRD_ITEM, EXPORT_STG_ITEM]);
    for (const [name, value] of [["CLOUDFLARE_D1_EXPORT_TOKEN_PRD", "fake-export-token-prd"], ["CLOUDFLARE_D1_EXPORT_TOKEN_STG", "fake-export-token-stg"]]) {
      const secret = h.ghSecrets.find((s) => s.name === name);
      assert.ok(secret, `${name} is set`);
      assert.equal(secret.input, value);
      assert.ok(!secret.args.join(" ").includes(value), "the value never sits on argv");
      assert.ok(!h.logs.join("\n").includes(value), "the minted value is never logged");
    }
  } finally { h.cleanup(); }
});

test("env mode keeps already-set export secrets and persists supplied values without minting", async () => {
  const kept = makeHarness({
    envFileContent: "TF_ENCRYPTION='existing-tfe'\n",
    secretList: ["CLOUDFLARE_D1_EXPORT_TOKEN_PRD", "CLOUDFLARE_D1_EXPORT_TOKEN_STG"],
  });
  try {
    await runSetup(deps(kept, {
      argv: ["--source", "env", "--hostname", "dashboard.example.com", "--emails", "a@example.com", "--repo", "owner/repo"],
      env: { CLOUDFLARE_API_TOKEN: "tok" },
    }));
    assert.equal(exportTokenPosts(kept).length, 0, "existing secrets need no minting");
    assert.ok(!kept.ghSecrets.some((s) => s.name.startsWith("CLOUDFLARE_D1_EXPORT_TOKEN")), "existing secrets are not replaced");
    assert.match(kept.logs.join("\n"), /Keeping the GitHub secret CLOUDFLARE_D1_EXPORT_TOKEN_PRD/);
  } finally { kept.cleanup(); }

  const supplied = makeHarness({ envFileContent: "TF_ENCRYPTION='existing-tfe'\n" });
  try {
    await runSetup(deps(supplied, {
      argv: ["--source", "env", "--hostname", "dashboard.example.com", "--emails", "a@example.com", "--repo", "owner/repo"],
      env: { CLOUDFLARE_API_TOKEN: "tok", CLOUDFLARE_D1_EXPORT_TOKEN_PRD: "supplied-prd-fake", CLOUDFLARE_D1_EXPORT_TOKEN_STG: "supplied-stg-fake" },
    }));
    assert.equal(exportTokenPosts(supplied).length, 0, "supplied values need no minting");
    assert.equal(supplied.ghSecrets.find((s) => s.name === "CLOUDFLARE_D1_EXPORT_TOKEN_PRD").input, "supplied-prd-fake");
    assert.equal(supplied.ghSecrets.find((s) => s.name === "CLOUDFLARE_D1_EXPORT_TOKEN_STG").input, "supplied-stg-fake");
    const joined = supplied.logs.join("\n");
    assert.ok(!joined.includes("supplied-prd-fake") && !joined.includes("supplied-stg-fake"), "supplied values are never logged");
  } finally { supplied.cleanup(); }
});

const D1_WRITE_GROUP = { id: "d1-write-fake", name: "D1 Write", scopes: ["com.cloudflare.api.account"] };
const D1_READ_GROUP = { id: "d1-read-fake", name: "D1 Read", scopes: ["com.cloudflare.api.account"] };

function makeMintApi({ filtered = [], pages = {}, createResult, createError } = {}) {
  const calls = [];
  const api = async (path, opts = {}) => {
    calls.push({ path, opts });
    if (opts.method === "POST") {
      if (createError) throw createError;
      return createResult ?? { id: "tok-id", value: "minted-value-123", created_on: "2026-01-02T03:04:05Z" };
    }
    if (path.includes("name=D1%20Write")) {
      if (filtered instanceof Error) throw filtered;
      return filtered;
    }
    const m = path.match(/[?&]page=(\d+)/);
    if (m) return pages[m[1]] ?? [];
    if (path.includes("/tokens/permission_groups")) return [];
    throw new Error(`unexpected api ${path}`);
  };
  return { api, calls };
}

const nonD1Groups = (n, prefix = "non-d1") => Array.from({ length: n }, (_, i) => ({ id: `${prefix}-${i + 1}`, name: `Workers Scripts ${i + 1}`, scopes: ["com.cloudflare.api.account"] }));

test("mintD1ExportToken: queries ?name=D1%20Write&scope=... first (1 permission-group call)", async () => {
  const { api, calls } = makeMintApi({ filtered: [D1_READ_GROUP, D1_WRITE_GROUP] });
  const minted = await mintD1ExportToken("prd", { api, accountId: "acct-123", deployToken: "deploy-secret-123" });
  assert.equal(minted.value, "minted-value-123");
  assert.equal(minted.validFrom, "2026-01-02");
  assert.equal(minted.permissionGroup.id, "d1-write-fake");
  const pgCalls = calls.filter((c) => c.path.includes("/tokens/permission_groups"));
  assert.equal(pgCalls.length, 1);
  assert.ok(pgCalls[0].path.includes("name=D1%20Write&scope=com.cloudflare.api.account"));
  const post = calls.find((c) => c.opts.method === "POST");
  assert.deepEqual(post.opts.body.policies, [{ effect: "allow", permission_groups: [{ id: "d1-write-fake" }], resources: { "com.cloudflare.api.account.acct-123": "*" } }]);
});

test("mintD1ExportToken: reuses a passed permissionGroup without any lookup", async () => {
  const { api, calls } = makeMintApi({ filtered: [] });
  const minted = await mintD1ExportToken("stg", { api, accountId: "acct-123", permissionGroup: D1_WRITE_GROUP });
  assert.equal(minted.permissionGroup.id, "d1-write-fake");
  assert.equal(calls.filter((c) => c.path.includes("/tokens/permission_groups")).length, 0);
});

test("mintD1ExportToken: falls back to pagination when the filtered query returns []", async () => {
  const { api, calls } = makeMintApi({ filtered: [], pages: { 1: nonD1Groups(20), 2: [D1_WRITE_GROUP] } });
  const minted = await mintD1ExportToken("prd", { api, accountId: "acct-123" });
  assert.equal(minted.permissionGroup.id, "d1-write-fake");
  assert.deepEqual(calls.filter((c) => c.path.includes("/tokens/permission_groups")).map((c) => c.path), [
    "/accounts/acct-123/tokens/permission_groups?name=D1%20Write&scope=com.cloudflare.api.account",
    "/accounts/acct-123/tokens/permission_groups?per_page=100&page=1",
    "/accounts/acct-123/tokens/permission_groups?per_page=100&page=2",
  ]);
});

test("findD1WritePermissionGroup: pagination terminates on a short page or repeated ids", async () => {
  const short = makeMintApi({ filtered: [], pages: { 1: nonD1Groups(5), 2: [D1_WRITE_GROUP] } });
  assert.equal(await findD1WritePermissionGroup(short.api, "acct-123"), null, "a page with < 20 groups ends the walk");
  assert.equal(short.calls.filter((c) => c.path.includes("/tokens/permission_groups")).length, 2, "page 2 is never fetched after a short page 1");

  const page1 = nonD1Groups(20);
  const repeated = makeMintApi({ filtered: [], pages: { 1: page1, 2: [...page1], 3: [D1_WRITE_GROUP] } });
  assert.equal(await findD1WritePermissionGroup(repeated.api, "acct-123"), null, "repeated ids end the walk");
  assert.deepEqual(repeated.calls.filter((c) => c.path.includes("page=")).map((c) => c.path), [
    "/accounts/acct-123/tokens/permission_groups?per_page=100&page=1",
    "/accounts/acct-123/tokens/permission_groups?per_page=100&page=2",
  ], "page 3 is never fetched when page 2 repeats page 1");
});

test("mintD1ExportToken: 403 error names Account API Tokens Write + D1 Write, redacts account/deploy token, hints per source", async () => {
  const accountId = "account-secret-9999";
  const deployToken = "deploy-secret-9999";
  for (const [source, hint] of [
    ["1password", new RegExp(`paste its credential into the 1Password item ${EXPORT_PRD_ITEM}`)],
    ["env", /set CLOUDFLARE_D1_EXPORT_TOKEN_PRD in the environment \(or app\/\.env\) or as a GitHub secret/],
  ]) {
    const createError = new Error(`Cloudflare API POST /accounts/${accountId}/tokens failed: 403 token ${deployToken} forbidden`);
    const { api } = makeMintApi({ filtered: [D1_WRITE_GROUP], createError });
    await assert.rejects(mintD1ExportToken("prd", { api, accountId, source, deployToken }), (e) => {
      assert.match(e.message, /Account API Tokens: Edit \(Account API Tokens Write\)/);
      assert.match(e.message, /D1: Edit \(D1 Write\)/);
      assert.match(e.message, hint);
      assert.ok(!e.message.includes(accountId), `account id redacted (${source})`);
      assert.ok(!e.message.includes(deployToken), `deploy token redacted (${source})`);
      return true;
    });
  }
});

test("mintD1ExportToken: throws when no D1 Write group exists or the create response has no value", async () => {
  const noGroup = makeMintApi({ filtered: [], pages: { 1: [D1_READ_GROUP, { id: "d1-metadata-read-fake", name: "D1 Metadata Read", scopes: ["com.cloudflare.api.account"] }] } });
  await assert.rejects(mintD1ExportToken("prd", { api: noGroup.api, accountId: "acct-123" }), /no D1 Write permission group found/);
  const noValue = makeMintApi({ filtered: [D1_WRITE_GROUP], createResult: { id: "tok-id" } });
  await assert.rejects(mintD1ExportToken("prd", { api: noValue.api, accountId: "acct-123" }), /carried no token value/);
});

test("1password setup: when minting fails (403), TFE, token and settings items are already saved", async () => {
  const h = makeHarness({ snapshot: [] });
  try {
    const failingFetch = async (url, init = {}) => {
      if ((init.method || "GET") === "POST" && /\/accounts\/[^/]+\/tokens$/.test(String(url))) {
        return new Response(JSON.stringify({ success: false, errors: [{ message: `403 forbidden ${init.headers?.Authorization || ""} account acct` }] }), { status: 403 });
      }
      return h.fetchFn(url, init);
    };
    const { prompt } = makePrompt();
    await assert.rejects(runSetup(deps(h, {
      argv: ["--source", "1password", "--vault", "ai-job-search-bootstrap", "--hostname", "dashboard.example.com", "--emails", "a@example.com", "--repo", "owner/repo", "--keep-service-account"],
      prompt, fetchFn: failingFetch, env: { CLOUDFLARE_API_TOKEN: "deploy-secret-123" },
    })), (e) => {
      assert.match(e.message, /Account API Tokens: Edit \(Account API Tokens Write\)/);
      assert.match(e.message, /D1: Edit \(D1 Write\)/);
      assert.ok(!e.message.includes("deploy-secret-123"), "deploy token is redacted from the mint failure");
      return true;
    });
    assert.deepEqual(h.createdItems.map((c) => c.item.title), [TFE_ITEM, TOKEN_ITEM, SETTINGS_ITEM], "core items are safely stored before export-token minting is attempted");
  } finally { h.cleanup(); }
});

test("1password setup adopts supplied non-op:// export tokens without minting, and mints for op:// refs", async () => {
  const adopted = makeHarness({ snapshot: [] });
  try {
    await runSetup(deps(adopted, {
      argv: ["--source", "1password", "--vault", "ai-job-search-bootstrap", "--hostname", "dashboard.example.com", "--emails", "a@example.com", "--repo", "owner/repo", "--keep-service-account"],
      env: { CLOUDFLARE_API_TOKEN: "tok", CLOUDFLARE_D1_EXPORT_TOKEN_PRD: "supplied-prd-secret", CLOUDFLARE_D1_EXPORT_TOKEN_STG: "supplied-stg-secret" },
    }));
    assert.equal(exportTokenPosts(adopted).length, 0, "adopted values need no minting");
    assert.ok(!adopted.apiCalls.some((c) => c.url.includes("/tokens/permission_groups")), "no permission-group lookup when adopting");
    for (const [title, value] of [[EXPORT_PRD_ITEM, "supplied-prd-secret"], [EXPORT_STG_ITEM, "supplied-stg-secret"]]) {
      const item = adopted.createdItems.find((c) => c.item.title === title);
      assert.ok(item, `${title} item is created from the supplied value`);
      assert.deepEqual(Object.fromEntries(item.item.fields.map((f) => [f.id, f.value])), { credential: value, hostname: "api.cloudflare.com" });
      assert.ok(!adopted.logs.join("\n").includes(value), "supplied values are never logged");
    }
  } finally { adopted.cleanup(); }

  const opRef = makeHarness({ snapshot: [] });
  try {
    await runSetup(deps(opRef, {
      argv: ["--source", "1password", "--vault", "ai-job-search-bootstrap", "--hostname", "dashboard.example.com", "--emails", "a@example.com", "--repo", "owner/repo", "--keep-service-account"],
      env: { CLOUDFLARE_API_TOKEN: "tok", CLOUDFLARE_D1_EXPORT_TOKEN_PRD: "op://vault/item/credential", CLOUDFLARE_D1_EXPORT_TOKEN_STG: "  op://vault/item/credential  " },
    }));
    assert.equal(exportTokenPosts(opRef).length, 2, "op:// references are ignored as values and minted instead");
    assert.equal(opRef.createdItems.find((c) => c.item.title === EXPORT_PRD_ITEM).item.fields.find((f) => f.id === "credential").value, "fake-export-token-prd");
  } finally { opRef.cleanup(); }
});

test("switching env -> 1password deletes D1 export GitHub secrets and app/.env entries", async () => {
  assert.deepEqual(EXPORT_TOKEN_VARS, ["CLOUDFLARE_D1_EXPORT_TOKEN_PRD", "CLOUDFLARE_D1_EXPORT_TOKEN_STG"]);
  const h = makeHarness({
    snapshot: [],
    envFileContent: "CLOUDFLARE_D1_EXPORT_TOKEN_PRD=old-prd-secret\nCLOUDFLARE_D1_EXPORT_TOKEN_STG=old-stg-secret\nCLOUDFLARE_API_TOKEN=old\n",
  });
  try {
    await runSetup(deps(h, {
      argv: ["--source", "1password", "--vault", "ai-job-search-bootstrap", "--hostname", "dashboard.example.com", "--emails", "a@example.com", "--repo", "owner/repo", "--keep-service-account"],
      env: { CLOUDFLARE_API_TOKEN: "tok" },
    }));
    for (const name of EXPORT_TOKEN_VARS) {
      assert.ok(h.calls.some((c) => c.line === `gh secret delete ${name} -R owner/repo`), `${name} is deleted from GitHub secrets`);
    }
    const envText = readFileSync(h.envFile, "utf8");
    assert.doesNotMatch(envText, /CLOUDFLARE_D1_EXPORT_TOKEN_PRD|CLOUDFLARE_D1_EXPORT_TOKEN_STG/);
  } finally { h.cleanup(); }
});

test("1password bootstrap-only: mints missing export tokens and skips the GitHub settings tail", async () => {
  const h = makeHarness({ snapshot: [], envFileContent: "CLOUDFLARE_API_TOKEN=old\n" });
  try {
    const r = await runSetup(deps(h, {
      argv: ["--source", "1password", "--vault", "ai-job-search-bootstrap", "--hostname", "dashboard.example.com", "--emails", "a@example.com", "--repo", "owner/repo", "--keep-service-account", "--bootstrap-only"],
      env: { CLOUDFLARE_API_TOKEN: "tok" },
    }));
    assert.equal(r.bootstrapOnly, true);
    assert.equal(exportTokenPosts(h).length, 2, "missing per-environment export tokens are still minted");
    for (const title of [TFE_ITEM, TOKEN_ITEM, SETTINGS_ITEM, EXPORT_PRD_ITEM, EXPORT_STG_ITEM]) {
      assert.ok(h.createdItems.some((c) => c.item.title === title), `${title} item is still created`);
    }
    assert.ok(!h.calls.some((c) => c.line.startsWith("gh variable set")), "no gh variable set");
    assert.ok(!h.calls.some((c) => c.line.startsWith("gh variable delete")), "no gh variable delete");
    assert.ok(!h.calls.some((c) => c.line.startsWith("gh secret delete")), "no gh secret delete");
    assert.ok(!h.calls.some((c) => c.line.startsWith("gh secret set")), "no gh secret set");
    assert.match(h.logs.join("\n"), /bootstrap-only: skipping GitHub variable\/secret updates/);
    const envText = readFileSync(h.envFile, "utf8");
    assert.match(envText, /^CLOUDFLARE_API_TOKEN=old$/m, "the skipped tail leaves app/.env untouched");
    assert.doesNotMatch(envText, /OP_VAULT_BOOTSTRAP/);
  } finally { h.cleanup(); }
});

test("env mode calls gh secret list at most once and sets core secrets before minting export tokens", async () => {
  const h = makeHarness({ envFileContent: "" }); // no local TF_ENCRYPTION, no supplied export tokens
  try {
    await runSetup(deps(h, {
      argv: ["--source", "env", "--hostname", "dashboard.example.com", "--emails", "a@example.com", "--repo", "owner/repo"],
      env: { CLOUDFLARE_API_TOKEN: "tok" },
    }));
    assert.equal(h.calls.filter((c) => c.line.startsWith("gh secret list")).length, 1, "one list covers both TF_ENCRYPTION and the export tokens");
    assert.ok(h.ghSecrets.some((s) => s.name === "TF_ENCRYPTION"), "TF_ENCRYPTION is generated and set when absent everywhere");
    const coreIdx = h.timeline.findIndex((t) => t.includes("gh secret set CLOUDFLARE_API_TOKEN"));
    const mintIdx = h.timeline.findIndex((t) => t.startsWith("fetch POST") && t.includes("/accounts/acct/tokens"));
    assert.ok(coreIdx >= 0 && mintIdx >= 0 && coreIdx < mintIdx, `core secrets (index ${coreIdx}) are set before minting (index ${mintIdx})`);
    assert.equal(exportTokenPosts(h).length, 2);
    assert.match(h.logs.join("\n"), /the three settings, TF_ENCRYPTION, and per-environment D1 export tokens/);
  } finally { h.cleanup(); }
});

test("createOpItem redacts concealed field values (length >= 6) from op errors", () => {
  const h = makeHarness();
  try {
    const secret = "concealed-secret-12345";
    const logs = [];
    const exec = () => {
      const e = new Error("op item create failed");
      e.stderr = `boom ${secret} leaked`;
      e.stdout = `out ${secret}`;
      e.status = 1;
      throw e;
    };
    assert.throws(() => createOpItem("vault-x", {
      title: "item-x", category: "API_CREDENTIAL",
      fields: [
        { id: "credential", label: "credential", type: "CONCEALED", value: secret },
        { id: "short", label: "short", type: "CONCEALED", value: "tok" },
      ],
    }, { exec, log: (m) => logs.push(String(m)), tmpDir: h.dir }), (e) => {
      assert.ok(!e.message.includes(secret), "error message is redacted");
      assert.ok(!String(e.stderr || "").includes(secret), "error stderr is redacted");
      assert.ok(!String(e.stdout || "").includes(secret), "error stdout is redacted");
      assert.match(e.message, /boom/);
      return true;
    });
    assert.ok(!logs.join("\n").includes(secret), "logged op output is redacted");
  } finally { h.cleanup(); }
});
