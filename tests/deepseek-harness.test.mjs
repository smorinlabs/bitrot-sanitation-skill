// node --test tests/deepseek-harness.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, "..");
const PLUGIN_DIR = join(ROOT, "plugins", "brot", "deepseek-harness");

const plugin = await import("../plugins/brot/deepseek-harness/brot.mjs");

function makeTmp(label) {
  return mkdtempSync(join(tmpdir(), `brot-dsh-${label}-`));
}

// Install a tiny fake `brot` executable in a temp dir that logs each call
// (argv, PLUGIN_ROOT, parsed JSON payload) and emits configurable stdout per event.
function makeFakeBrot(dir, responses = {}) {
  const binDir = join(dir, "bin");
  mkdirSync(binDir, { recursive: true });
  const logFile = join(dir, "calls.jsonl");
  const respFile = join(dir, "responses.json");
  writeFileSync(respFile, JSON.stringify(responses));
  const script = join(binDir, "brot");
  writeFileSync(
    script,
    `#!/usr/bin/env node
import { appendFileSync, readFileSync } from "node:fs";
const argv = process.argv.slice(2);
const stdin = readFileSync(0, "utf8");
let payload = null;
try { payload = JSON.parse(stdin); } catch { payload = stdin; }
appendFileSync(${JSON.stringify(logFile)}, JSON.stringify({
  argv,
  pluginRoot: process.env.PLUGIN_ROOT ?? null,
  payload,
}) + "\\n");
const responses = JSON.parse(readFileSync(${JSON.stringify(respFile)}, "utf8"));
const ev = argv[2];
if (Object.prototype.hasOwnProperty.call(responses, ev)) {
  process.stdout.write(responses[ev]);
}
`,
  );
  chmodSync(script, 0o755);
  return {
    binDir,
    readCalls() {
      try {
        return readFileSync(logFile, "utf8")
          .trim()
          .split("\n")
          .filter(Boolean)
          .map((l) => JSON.parse(l));
      } catch {
        return [];
      }
    },
    setResponses(next) {
      writeFileSync(respFile, JSON.stringify(next));
    },
  };
}

function fakeCtx({ cwd = "/w/demo", agents = new Map() } = {}) {
  const listeners = new Map();
  const cleanups = [];
  const ctx = {
    on(event, fn) {
      const list = listeners.get(event) ?? [];
      list.push(fn);
      listeners.set(event, list);
      return () => {
        const cur = listeners.get(event);
        if (cur) listeners.set(event, cur.filter((f) => f !== fn));
      };
    },
    effect(fn) {
      const dispose = fn();
      if (typeof dispose === "function") cleanups.push(dispose);
    },
    get(service) {
      if (service === "workingDirectory") {
        return { get: (session) => session?.header?.cwd ?? cwd };
      }
      if (service === "agents") {
        return { get: (id) => agents.get(id) };
      }
      return undefined;
    },
  };
  return {
    ctx,
    agents,
    async emit(event, ...args) {
      for (const fn of listeners.get(event) ?? []) {
        await fn(...args);
      }
    },
    async waterfall(event, ...args) {
      const list = listeners.get(event) ?? [];
      let i = 0;
      const terminal = args[args.length - 1];
      const baseArgs = args.slice(0, -1);
      const next = async () => {
        if (i < list.length) {
          const fn = list[i++];
          return await fn(...baseArgs, next);
        }
        return terminal();
      };
      return await next();
    },
    dispose() {
      for (const fn of cleanups) fn();
    },
  };
}

function makeAgent(id, { cwd = "/w/demo", origin, isSeeded, parentSession } = {}) {
  const injected = [];
  return {
    injected,
    session: {
      id,
      header: { id, cwd, origin, isSeeded, parentSession },
    },
    inject(msg) {
      injected.push(msg);
    },
  };
}

async function waitForCalls(fake, count, timeoutMs = 4000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const got = fake.readCalls();
    if (got.length >= count) return got;
    await new Promise((r) => setTimeout(r, 20));
  }
  return fake.readCalls();
}

test("bundle metadata and version stay in sync with plugin.meta.toml", () => {
  const meta = readFileSync(join(ROOT, "plugins", "brot", "plugin.meta.toml"), "utf8");
  const wantVersion = meta.match(/^version = "([^"]+)"/m)?.[1];
  assert.ok(wantVersion, "plugin.meta.toml must declare version");
  const pkg = JSON.parse(readFileSync(join(PLUGIN_DIR, "package.json"), "utf8"));
  assert.equal(pkg.name, "brot-deepseek-harness");
  assert.equal(pkg.version, wantVersion);
  assert.equal(pkg.exports["."], "./brot.mjs");
  assert.equal(pkg.dsh.bundle.patch, "./cordis.patch.yml");
  const patch = readFileSync(join(PLUGIN_DIR, "cordis.patch.yml"), "utf8");
  assert.match(patch, /id:\s*brot/);
  assert.match(patch, /name:\s*brot-deepseek-harness/);
  assert.equal(plugin.name, "brot");
  assert.equal(typeof plugin.apply, "function");
});

test("session-start computes JSONL transcriptPath, passes PLUGIN_ROOT, and injects v4 UserMessage", async () => {
  const dir = makeTmp("start");
  const dshHome = join(dir, "dsh-home");
  mkdirSync(dshHome, { recursive: true });
  const fake = makeFakeBrot(dir, {
    "session-start": '{"context":"1 blocker cleared"}\n',
  });
  const oldPath = process.env.PATH;
  const oldDshHome = process.env.DSH_HOME;
  process.env.PATH = `${fake.binDir}:${oldPath}`;
  process.env.DSH_HOME = dshHome;
  try {
    const harness = fakeCtx();
    plugin.apply(harness.ctx);
    const agent = makeAgent("ses-1", { cwd: "/w/demo" });
    await harness.emit("agent/created", { agent, source: "startup" });

    const calls = await waitForCalls(fake, 1);
    assert.equal(calls.length, 1);
    assert.deepEqual(calls[0].argv, ["hook", "deepseek-harness", "session-start"]);
    assert.equal(calls[0].pluginRoot, PLUGIN_DIR);
    assert.equal(calls[0].payload.sessionId, "ses-1");
    assert.equal(calls[0].payload.source, "startup");
    assert.equal(calls[0].payload.cwd, "/w/demo");
    assert.equal(
      calls[0].payload.transcriptPath,
      join(dshHome, "sessions", "--w-demo--", "ses-1", "session.v4.jsonl.zstd"),
    );

    assert.equal(agent.injected.length, 1);
    const msg = agent.injected[0];
    assert.equal(msg.role, "user");
    assert.match(msg.id, /^[0-9a-f-]{36}$/i);
    assert.deepEqual(msg.source, { kind: "brot" });
    assert.deepEqual(msg.content, [{ type: "text", text: "1 blocker cleared" }]);
    assert.equal(Object.isFrozen(msg), true);

    // When SQLite persistence file exists, transcriptPath is omitted.
    mkdirSync(join(dshHome, "sessions", ".segments"), { recursive: true });
    writeFileSync(join(dshHome, "sessions", ".segments", "sessions.sqlite"), "");
    const agent2 = makeAgent("ses-2", {
      cwd: "/w/demo",
      origin: "rewind",
      isSeeded: true,
      parentSession: "ses-1",
    });
    await harness.emit("agent/created", { agent: agent2, source: "startup" });
    const calls2 = await waitForCalls(fake, 2);
    assert.equal(calls2[1].payload.transcriptPath, undefined);
    assert.equal(calls2[1].payload.origin, "rewind");
    assert.equal(calls2[1].payload.isSeeded, true);
    assert.equal(calls2[1].payload.parentSession, "ses-1");

    // Subagent origin does not inject context.
    const sub = makeAgent("ses-sub", { origin: "subagent", parentSession: "ses-1" });
    await harness.emit("agent/created", { agent: sub, source: "startup" });
    await waitForCalls(fake, 3);
    assert.equal(sub.injected.length, 0);

    // Agent disposal sends session-end.
    await harness.emit("agent/disposed", { agent });
    const calls4 = await waitForCalls(fake, 4);
    assert.deepEqual(calls4[3].argv, ["hook", "deepseek-harness", "session-end"]);
    assert.equal(calls4[3].payload.sessionId, "ses-1");
    assert.equal(calls4[3].payload.reason, "disposed");
    harness.dispose();
  } finally {
    process.env.PATH = oldPath;
    if (oldDshHome === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = oldDshHome;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("pre-tool guard handles deny, warn via post-execute additionalContexts, remote skip, and fail-open", async () => {
  const dir = makeTmp("guard");
  const fake = makeFakeBrot(dir, {
    "pre-tool": '{"decision":"deny","reason":"tracked object obj_1; run brot object clean obj_1"}\n',
  });
  const oldPath = process.env.PATH;
  process.env.PATH = `${fake.binDir}:${oldPath}`;
  try {
    const harness = fakeCtx();
    plugin.apply(harness.ctx);
    const agent = makeAgent("ses-g");

    // 1. Deny blocks without calling next().
    let nextCalled = 0;
    const denied = await harness.waterfall(
      "tools/pre-execute",
      {
        name: "bash",
        callId: "c1",
        agent,
        arguments: { command: "rm -rf /w/demo/out" },
      },
      async () => {
        nextCalled += 1;
        return { kind: "allow" };
      },
    );
    assert.deepEqual(denied, {
      kind: "deny",
      reason: "tracked object obj_1; run brot object clean obj_1",
    });
    assert.equal(nextCalled, 0);

    // 2. Non-shell and remote host bypass pre-tool without spawning brot.
    const callsBeforeSkip = fake.readCalls().length;
    await harness.waterfall(
      "tools/pre-execute",
      { name: "read", callId: "c2", agent, arguments: { file_path: "/w/demo/a" } },
      async () => ({ kind: "allow" }),
    );
    await harness.waterfall(
      "tools/pre-execute",
      {
        name: "bash",
        callId: "c3",
        host: "ssh://remote",
        agent,
        arguments: { command: "rm -rf /tmp/x" },
      },
      async () => ({ kind: "allow" }),
    );
    assert.equal(fake.readCalls().length, callsBeforeSkip);

    // 3. Warn delegates to next() and prepends v4 UserMessage on tools/post-execute.
    fake.setResponses({
      "pre-tool": '{"decision":"warn","reason":"guard warn","context":"warn: use brot object clean obj_1"}\n',
    });
    const allowed = await harness.waterfall(
      "tools/pre-execute",
      { name: "pwsh", callId: "c4", agent, arguments: { command: "rm /w/demo/a" } },
      async () => ({ kind: "allow" }),
    );
    assert.deepEqual(allowed, { kind: "allow" });

    const existingCtx = { id: "downstream", role: "user", content: [{ type: "text", text: "other" }], source: { kind: "other" } };
    const post = await harness.waterfall(
      "tools/post-execute",
      { name: "pwsh", callId: "c4", agent },
      { isError: false },
      async () => ({ kind: "accept", additionalContexts: [existingCtx] }),
    );
    assert.equal(post.kind, "accept");
    assert.equal(post.additionalContexts.length, 2);
    assert.equal(post.additionalContexts[0].content[0].text, "warn: use brot object clean obj_1");
    assert.deepEqual(post.additionalContexts[0].source, { kind: "brot" });
    assert.equal(post.additionalContexts[1], existingCtx);

    // 4. Fail-open on malformed stdout and missing brot.
    for (const out of ["", "not json\n", "[]\n", '{"decision":"allow"}\n']) {
      fake.setResponses({ "pre-tool": out });
      const res = await harness.waterfall(
        "tools/pre-execute",
        { name: "bash", callId: "c5", agent, arguments: { command: "rm /w/a" } },
        async () => ({ kind: "allow" }),
      );
      assert.deepEqual(res, { kind: "allow" });
    }
    process.env.PATH = join(dir, "empty-path");
    const missingRes = await harness.waterfall(
      "tools/pre-execute",
      { name: "bash", callId: "c6", agent, arguments: { command: "rm /w/a" } },
      async () => ({ kind: "allow" }),
    );
    assert.deepEqual(missingRes, { kind: "allow" });
    harness.dispose();
  } finally {
    process.env.PATH = oldPath;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("tools/result trims huge write/shell payloads, skips untracked/remote tools, and forwards subagent/compaction", async () => {
  const dir = makeTmp("tools");
  const fake = makeFakeBrot(dir, {
    "post-compact": '{"context":"1 tracked object after compaction"}\n',
  });
  const oldPath = process.env.PATH;
  process.env.PATH = `${fake.binDir}:${oldPath}`;
  try {
    const parent = makeAgent("ses-parent", { cwd: "/w/demo" });
    const child = makeAgent("ses-child", { cwd: "/w/demo/sub" });
    const harness = fakeCtx({
      agents: new Map([
        ["ses-parent", parent],
        ["ses-child", child],
      ]),
    });
    plugin.apply(harness.ctx);

    // Giant write payload trimmed so content/before/after never blow brot's 1 MiB cap.
    const huge = "x".repeat(2_000_000);
    await harness.emit(
      "tools/result",
      {
        name: "write",
        callId: "w1",
        agent: parent,
        arguments: { file_path: "/w/demo/big.txt", content: huge },
      },
      {
        isError: false,
        value: { path: "/w/demo/big.txt", operation: "create", before: "", after: huge },
        meta: { path: "/w/demo/big.txt", operation: "create", after: huge },
      },
    );

    // Giant bash stdout preserves head AND tail (e.g. PR URL / PTY exit trailer).
    const bigStdout = `HEADER\n${"m".repeat(120_000)}\nhttps://github.com/acme/demo/pull/99\n`;
    await harness.emit(
      "tools/result",
      {
        name: "bash",
        callId: "b1",
        agent: parent,
        arguments: { command: "gh pr create --fill" },
      },
      {
        isError: false,
        value: { kind: "foreground", cwd: "/w/demo", exitCode: 0, stdout: { text: bigStdout } },
      },
    );

    // Skipped: remote host, read, str_replace_editor non-create.
    await harness.emit(
      "tools/result",
      { name: "bash", callId: "r1", host: "ssh://box", agent: parent, arguments: { command: "ls" } },
      { isError: false, value: { kind: "foreground", exitCode: 0 } },
    );
    await harness.emit(
      "tools/result",
      { name: "read", callId: "r2", agent: parent, arguments: { file_path: "/w/a" } },
      { isError: false },
    );
    await harness.emit(
      "tools/result",
      {
        name: "str_replace_editor",
        callId: "r3",
        agent: parent,
        arguments: { command: "str_replace", path: "/w/a" },
      },
      { isError: false },
    );
    // Forwarded: str_replace_editor create.
    await harness.emit(
      "tools/result",
      {
        name: "str_replace_editor",
        callId: "s1",
        agent: parent,
        arguments: { command: "create", path: "/w/new.txt", file_text: huge },
      },
      { isError: false },
    );

    // Subagent start + stop (remembers cwd even after child leaves registry).
    await harness.emit("subagent/start", {
      parentSessionId: "ses-parent",
      id: "ses-child",
      provider: "dsh-subagent",
      runId: "run-1",
      local: true,
    });
    harness.agents.delete("ses-child");
    await harness.emit("subagent/end", {
      parentSessionId: "ses-parent",
      id: "ses-child",
      provider: "dsh-subagent",
      runId: "run-1",
      local: true,
      stopReason: "completed",
    });

    // Compaction: errored compaction ignored; clean compaction injects asynchronously.
    await harness.emit("session/event", parent.session, {
      type: "compaction/end",
      data: { error: "cancelled" },
    });
    await harness.emit("session/event", parent.session, {
      type: "compaction/end",
      data: {},
    });
    // Must NOT have injected synchronously during session/event.
    assert.equal(parent.injected.length, 0);

    const calls = await waitForCalls(fake, 6);
    assert.deepEqual(
      calls.map((c) => c.argv[2]).sort(),
      ["post-compact", "subagent-start", "subagent-stop", "tool-after", "tool-after", "tool-after"],
    );
    const byCallId = new Map(
      calls.filter((c) => c.argv[2] === "tool-after").map((c) => [c.payload.callId, c]),
    );
    const writeCall = byCallId.get("w1");
    const bashCall = byCallId.get("b1");
    const strReplaceCall = byCallId.get("s1");
    const subStart = calls.find((c) => c.argv[2] === "subagent-start");
    const subStop = calls.find((c) => c.argv[2] === "subagent-stop");

    // Verify trimmed write payload.
    assert.deepEqual(writeCall.payload.input, { file_path: "/w/demo/big.txt" });
    assert.equal(writeCall.payload.result.value.operation, "create");
    assert.equal(writeCall.payload.result.value.after, undefined);
    // Verify capped bash stdout kept both head and tail within MAX_OUTPUT_CHARS.
    const outText = bashCall.payload.result.value.stdout.text;
    assert.ok(outText.length <= 65_536);
    assert.ok(outText.startsWith("HEADER\n"));
    assert.ok(outText.endsWith("https://github.com/acme/demo/pull/99\n"));
    // Verify str_replace_editor create trimmed file_text.
    assert.deepEqual(strReplaceCall.payload.input, { command: "create", path: "/w/new.txt" });
    // Verify subagent start/stop.
    assert.equal(subStart.payload.parentSessionId, "ses-parent");
    assert.equal(subStart.payload.id, "ses-child");
    assert.equal(subStart.payload.cwd, "/w/demo/sub");
    assert.equal(subStop.payload.stopReason, "completed");
    assert.equal(subStop.payload.cwd, "/w/demo/sub");

    // Wait for async post-compact injection to land.
    const deadline = Date.now() + 2000;
    while (parent.injected.length === 0 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 20));
    }
    assert.equal(parent.injected.length, 1);
    assert.equal(parent.injected[0].content[0].text, "1 tracked object after compaction");
    harness.dispose();
  } finally {
    process.env.PATH = oldPath;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("stalled brot subprocess fails open after finite deadline (including SIGTERM-ignoring child)", async () => {
  const dir = makeTmp("stalled-brot");
  const binDir = join(dir, "bin");
  const pidFile = join(dir, "stalled.pid");
  mkdirSync(binDir, { recursive: true });
  const script = join(binDir, "brot");
  writeFileSync(
    script,
    `#!/usr/bin/env node
import { writeFileSync } from "node:fs";
process.on("SIGTERM", () => {});
writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));
setInterval(() => {}, 60_000);
`,
  );
  chmodSync(script, 0o755);

  const oldPath = process.env.PATH;
  process.env.PATH = `${binDir}:${oldPath}`;
  try {
    const harness = fakeCtx();
    plugin.apply(harness.ctx);
    const agent = makeAgent("ses-stall", { cwd: "/w/demo" });

    // 1. Awaited pre-tool fails open to next() and kills the stalled child.
    const started = Date.now();
    let nextCalled = false;
    const decision = await harness.waterfall(
      "tools/pre-execute",
      {
        callId: "c-stall",
        name: "bash",
        arguments: { command: "rm -rf /tmp/scratch" },
        agent,
      },
      async () => {
        nextCalled = true;
        return { kind: "allow" };
      },
    );
    const elapsedMs = Date.now() - started;

    assert.equal(nextCalled, true, "pre-tool must fail open to next() when brot stalls");
    assert.deepEqual(decision, { kind: "allow" });
    assert.ok(elapsedMs >= 1500 && elapsedMs < 8000, `expected timeout ~2s, got ${elapsedMs}ms`);

    const pid = Number(readFileSync(pidFile, "utf8").trim());
    assert.ok(Number.isInteger(pid) && pid > 0);
    const killDeadline = Date.now() + 2000;
    let alive = true;
    while (alive && Date.now() < killDeadline) {
      try {
        process.kill(pid, 0);
        await new Promise((r) => setTimeout(r, 25));
      } catch {
        alive = false;
      }
    }
    assert.equal(alive, false, `stalled child pid ${pid} should have been terminated`);

    // 2. Fire-and-forget call (`agent/disposed`) also kills a stalled child.
    rmSync(pidFile, { force: true });
    await harness.emit("agent/disposed", { agent });
    const spawnDeadline = Date.now() + 2000;
    while (Date.now() < spawnDeadline) {
      try {
        if (readFileSync(pidFile, "utf8").trim()) break;
      } catch {}
      await new Promise((r) => setTimeout(r, 25));
    }
    const bgPid = Number(readFileSync(pidFile, "utf8").trim());
    assert.ok(Number.isInteger(bgPid) && bgPid > 0);
    const bgKillDeadline = Date.now() + 5000;
    let bgAlive = true;
    while (bgAlive && Date.now() < bgKillDeadline) {
      try {
        process.kill(bgPid, 0);
        await new Promise((r) => setTimeout(r, 50));
      } catch {
        bgAlive = false;
      }
    }
    assert.equal(bgAlive, false, `stalled fire-and-forget child pid ${bgPid} should have been terminated`);
    harness.dispose();
  } finally {
    process.env.PATH = oldPath;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("end-to-end replay against real brot binary (when BROT_FIXTURES is set)", async (t) => {
  if (!process.env.BROT_FIXTURES) {
    t.skip("BROT_FIXTURES is not set");
    return;
  }
  const probe = spawnSync("brot", ["--version", "-o", "json"], { encoding: "utf8" });
  if (probe.status !== 0) {
    assert.fail("BROT_FIXTURES is set but brot is not runnable on PATH");
  }
  // Skip cleanly if the installed `brot` binary does not yet support
  // `deepseek-harness` (e.g. cross-repo CI running against `main` before
  // Harness::DeepSeekHarness merges).
  const probeDir = makeTmp("probe-dsh");
  let supportsDsh = false;
  try {
    const probeEnv = {
      ...process.env,
      BROT_DB: join(probeDir, "brot.db"),
      XDG_STATE_HOME: join(probeDir, "state"),
      XDG_CONFIG_HOME: join(probeDir, "config"),
    };
    const docProbe = spawnSync("brot", ["doctor", "-o", "json"], {
      encoding: "utf8",
      env: probeEnv,
    });
    if (docProbe.status === 0) {
      const parsed = JSON.parse(docProbe.stdout);
      supportsDsh = Boolean(
        parsed?.doctor?.hooks?.harnesses?.some((h) => h.harness === "deepseek-harness"),
      );
    }
  } finally {
    rmSync(probeDir, { recursive: true, force: true });
  }
  if (!supportsDsh) {
    t.skip("installed brot does not support harness 'deepseek-harness' yet");
    return;
  }
  const dir = makeTmp("real-brot");
  const dshHome = join(dir, "dsh-home");
  const work = join(dir, "work");
  mkdirSync(dshHome, { recursive: true });
  mkdirSync(work, { recursive: true });
  const db = join(dir, "data", "brot.db");
  const cfg = join(dir, "brot_config.toml");
  writeFileSync(cfg, '[guard]\nmode = "block"\n');
  // Mount brot.mjs in $DSH_HOME/cordis.patch.yml so `brot doctor` detects it.
  writeFileSync(
    join(dshHome, "cordis.patch.yml"),
    `- insert:\n    - id: brot\n      name: ${join(PLUGIN_DIR, "brot.mjs")}\n`,
  );

  const savedEnv = {
    BROT_DB: process.env.BROT_DB,
    BROT_CONFIG: process.env.BROT_CONFIG,
    XDG_STATE_HOME: process.env.XDG_STATE_HOME,
    XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME,
    DSH_HOME: process.env.DSH_HOME,
    BROT_SESSION: process.env.BROT_SESSION,
  };
  process.env.BROT_DB = db;
  process.env.BROT_CONFIG = cfg;
  process.env.XDG_STATE_HOME = join(dir, "state");
  process.env.XDG_CONFIG_HOME = join(dir, "xdg-config");
  process.env.DSH_HOME = dshHome;
  delete process.env.BROT_SESSION;

  try {
    // Initialize DB.
    const init = spawnSync("brot", ["doctor", "--fix"], { encoding: "utf8" });
    assert.equal(init.status, 0, init.stderr);

    const agent = makeAgent("dsh-e2e-1", { cwd: work });
    const harness = fakeCtx({ cwd: work, agents: new Map([["dsh-e2e-1", agent]]) });
    plugin.apply(harness.ctx);

    await harness.emit("agent/created", { agent, source: "startup" });

    // Register a file via DSH_SESSION_ID attribution (clearing ambient harness
    // session vars so running tests inside another agent does not shadow it)
    // and verify pre-tool block + post-compact inject.
    const scratch = join(work, "scratch.txt");
    writeFileSync(scratch, "hi");
    const regEnv = { ...process.env, DSH_SESSION_ID: "dsh-e2e-1" };
    for (const key of [
      "BROT_SESSION",
      "CLAUDE_CODE_SESSION_ID",
      "CODEX_THREAD_ID",
      "MUSE_SESSION_ID",
      "OPENCODE_SESSION_ID",
      "ANTIGRAVITY_CONVERSATION_ID",
      "BORG1_SESSION_ID",
      "PI_SESSION_ID",
    ]) {
      delete regEnv[key];
    }
    const reg = spawnSync("brot", ["object", "register", scratch, "--type", "file"], {
      encoding: "utf8",
      env: regEnv,
    });
    assert.equal(reg.status, 0, reg.stderr);

    const blocked = await harness.waterfall(
      "tools/pre-execute",
      {
        name: "bash",
        callId: "c-block",
        agent,
        arguments: { command: `rm -f ${scratch}` },
      },
      async () => ({ kind: "allow" }),
    );
    assert.equal(blocked.kind, "deny");
    assert.match(blocked.reason, /brot object clean obj_1/);

    await harness.emit("session/event", agent.session, { type: "compaction/end", data: {} });
    const deadline = Date.now() + 3000;
    while (agent.injected.length === 0 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 25));
    }
    assert.equal(agent.injected.length, 1);
    assert.match(agent.injected[0].content[0].text, /obj_1/);

    await harness.emit("agent/disposed", { agent });
    await new Promise((r) => setTimeout(r, 150));

    // Verify brot doctor sees deepseek-harness declared with recorded events.
    const doc = spawnSync("brot", ["doctor", "-o", "json"], { encoding: "utf8" });
    assert.equal(doc.status, 0, doc.stderr);
    const parsed = JSON.parse(doc.stdout);
    const dsh = parsed.doctor.hooks.harnesses.find((h) => h.harness === "deepseek-harness");
    assert.ok(dsh, "doctor must report deepseek-harness");
    assert.equal(dsh.declaration, "declared");
    assert.equal(dsh.trust, "not-applicable");
    assert.ok(dsh.events >= 3, `expected >= 3 events, got ${dsh.events}`);
    assert.equal(dsh.errors, 0);
    const expectedVersion = JSON.parse(readFileSync(join(PLUGIN_DIR, "package.json"), "utf8")).version;
    assert.equal(dsh.plugin_version, expectedVersion);
    harness.dispose();
  } finally {
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    rmSync(dir, { recursive: true, force: true });
  }
});
