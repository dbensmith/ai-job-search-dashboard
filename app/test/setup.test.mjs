import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough, Readable } from "node:stream";
import {
  TOKEN_ITEM, SETTINGS_ITEM, TFE_ITEM, EXPORT_TOKEN_ITEMS, pickD1PermissionGroup, parseSetupArgs, getExistingValues,
  getVaultSnapshot, setEnvLocal, newTfe, promptHidden, runSetup,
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

function makeHarness({ snapshot = [], listMode = "ok", values = {}, envFileContent = null, secretList = [], saToken = "SA-TOKEN-SECRET", verify = null, permissionGroups = [
  { id: "workers-scripts-edit-fake", name: "Workers Scripts Edit", scopes: ["com.cloudflare.api.account"] },
  { id: "d1-edit-fake", name: "D1 Edit", scopes: ["com.cloudflare.api.account"] },
  { id: "d1-read-fake", name: "D1 Read", scopes: ["com.cloudflare.api.account"] },
] } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "setup-test-"));
  const envFile = join(dir, ".env");
  if (envFileContent !== null) writeFileSync(envFile, envFileContent, "utf8");
  const calls = [];
  const apiCalls = [];
  const createdItems = [];
  const opRunRefs = [];
  const ghSecrets = [];
  const exec = (cmd, args, opts = {}) => {
    calls.push({ cmd, args: [...args], input: opts.input, line: [cmd, ...args].join(" ") });
    if (cmd === "op" && args[0] === "item" && args[1] === "list") {
      if (listMode === "duplicate") throw opError(`More than one vault matches ${args[3]}`);
      if (listMode === "auth") throw opError("RequestDelegatedSession: account is not signed in (locked)");
      if (listMode === "notfound") throw opError(`${args[3]} isn't a vault: vault not found`);
      return JSON.stringify(snapshot);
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
  return { dir, envFile, calls, apiCalls, createdItems, opRunRefs, ghSecrets, exec, fetchFn, logs, cleanup, log: (m) => logs.push(String(m)) };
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
    assert.deepEqual(h.createdItems.map((c) => c.item.title), [TFE_ITEM, EXPORT_PRD_ITEM, EXPORT_STG_ITEM, TOKEN_ITEM, SETTINGS_ITEM]);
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
    assert.deepEqual(h.createdItems.map((c) => c.item.title), [EXPORT_PRD_ITEM, EXPORT_STG_ITEM, SETTINGS_ITEM], "token and tfe items are kept");
    assert.ok(h.calls.some((c) => c.line.startsWith(`op item edit ${TOKEN_ITEM}`) && c.line.includes("validFrom=2026-01-02") && c.line.includes("expires=2027-01-02")));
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
    assert.deepEqual(h.createdItems.map((c) => c.item.title), [EXPORT_PRD_ITEM, EXPORT_STG_ITEM, SETTINGS_ITEM], "the rest of setup still runs");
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

test("pickD1PermissionGroup: read-flavoured D1 preferred, else any D1, else null", () => {
  const groups = [
    { id: "workers-scripts-edit-fake", name: "Workers Scripts Edit" },
    { id: "d1-edit-fake", name: "D1 Edit" },
    { id: "d1-read-fake", name: "D1 Read" },
  ];
  assert.equal(pickD1PermissionGroup(groups).id, "d1-read-fake");
  assert.equal(pickD1PermissionGroup([...groups].reverse()).id, "d1-read-fake", "input order does not matter");
  assert.equal(pickD1PermissionGroup(groups.filter((g) => g.id !== "d1-read-fake")).id, "d1-edit-fake");
  assert.equal(pickD1PermissionGroup([{ id: "workers-scripts-edit-fake", name: "Workers Scripts Edit" }]), null);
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
    assert.ok(h.apiCalls.some((c) => c.method === "GET" && c.url.includes("/tokens/permission_groups?per_page=100")), "permission groups are discovered first");
    const posts = exportTokenPosts(h);
    assert.equal(posts.length, 2);
    assert.deepEqual(posts.map((c) => c.body.name), [EXPORT_PRD_ITEM, EXPORT_STG_ITEM]);
    for (const post of posts) {
      assert.deepEqual(post.body.policies, [{
        effect: "allow",
        permission_groups: [{ id: "d1-read-fake" }],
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
