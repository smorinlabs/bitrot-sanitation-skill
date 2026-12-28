// node --test tests/deepseek-harness.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { execFileSync, spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, "..");
const PLUGIN_DIR = join(ROOT, "plugins", "brot", "deepseek-harness");
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const plugin = await import("../plugins/brot/deepseek-harness/brot.mjs");

function makeTmp(label) {
  return mkdtempSync(join(tmpdir(), `brot-dsh-${label}-`));
}

function assertV2Envelope(payload, expectedEvent) {
  assert.equal(payload.v, 2);
  assert.equal(payload.event, expectedEvent);
  assert.match(payload.instance_id, UUID_RE);
  assert.equal(payload.pid, process.pid);
  assert.equal(typeof payload.evidence, "object");
  assert.ok(payload.evidence !== null && !Array.isArray(payload.evidence));
  assert.equal(typeof payload.harness_fields, "object");
  assert.ok(payload.harness_fields !== null && !Array.isArray(payload.harness_fields));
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
    async dispose() {
      await Promise.all(cleanups.map((fn) => fn()));
    },
  };
}

function makeAgent(id, { cwd = "/w/demo", origin, isSeeded, parentSession, clearedFrom } = {}) {
  const injected = [];
  return {
    injected,
    session: {
      id,
      header: { id, cwd, origin, isSeeded, parentSession, clearedFrom },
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

test("bundle metadata, literal brot doctor spawn form, and version stay in sync with plugin.meta.toml", () => {
  const src = readFileSync(join(PLUGIN_DIR, "brot.mjs"), "utf8");
  assert.match(src, /spawn\(\s*"brot"\s*,\s*\[\s*"hook"\s*,\s*"deepseek-harness"\s*,\s*event\s*\]/);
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

test("session-start emits v2 envelopes with transcriptPath, PLUGIN_ROOT, v4 UserMessage, distinct instance_id, and dispose InstanceShutdown", async () => {
  const dir = makeTmp("start");
  const dshHome = join(dir, "dsh-home");
  mkdirSync(dshHome, { recursive: true });
  const fake = makeFakeBrot(dir, {
    "session-start": '{"context":"1 blocker cleared"}\n',
  });
  const oldPath = process.env.PATH;
  const oldDshHome = process.env.DSH_HOME;
  const oldPluginRoot = process.env.PLUGIN_ROOT;
  process.env.PATH = `${fake.binDir}:${oldPath}`;
  process.env.DSH_HOME = dshHome;
  delete process.env.PLUGIN_ROOT;
  try {
    const harness = fakeCtx();
    plugin.apply(harness.ctx);
    const agent = makeAgent("ses-1", { cwd: "/w/demo" });
    await harness.emit("agent/created", { agent, source: "startup" });

    const calls = await waitForCalls(fake, 1);
    assert.equal(calls.length, 1);
    assert.deepEqual(calls[0].argv, ["hook", "deepseek-harness", "session-start"]);
    assert.equal(calls[0].pluginRoot, PLUGIN_DIR);
    assertV2Envelope(calls[0].payload, "session-start");
    const instId = calls[0].payload.instance_id;
    assert.equal(calls[0].payload.session, "ses-1");
    assert.equal(calls[0].payload.cwd, "/w/demo");
    assert.deepEqual(calls[0].payload.evidence, {
      source: "startup",
      transcript: join(dshHome, "sessions", "--w-demo--", "ses-1", "session.v4.jsonl.zstd"),
    });
    assert.deepEqual(calls[0].payload.harness_fields, {
      event_type: "agent/created",
      source: "startup",
    });

    assert.equal(agent.injected.length, 1);
    const msg = agent.injected[0];
    assert.equal(msg.role, "user");
    assert.match(msg.id, UUID_RE);
    assert.deepEqual(msg.source, { kind: "brot" });
    assert.deepEqual(msg.content, [{ type: "text", text: "1 blocker cleared" }]);
    assert.equal(Object.isFrozen(msg), true);

    // When SQLite persistence file exists, transcript is omitted; rewind/isSeeded maps to source="fork".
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
    assertV2Envelope(calls2[1].payload, "session-start");
    assert.equal(calls2[1].payload.instance_id, instId);
    assert.deepEqual(calls2[1].payload.evidence, {
      source: "fork",
      forked_from: "ses-1",
    });
    assert.deepEqual(calls2[1].payload.harness_fields, {
      event_type: "agent/created",
      source: "startup",
      origin: "rewind",
      is_seeded: true,
    });

    // Subagent origin sends is_subagent + parent_session and does not inject context.
    const sub = makeAgent("ses-sub", { origin: "subagent", parentSession: "ses-1" });
    await harness.emit("agent/created", { agent: sub, source: "startup" });
    const calls3 = await waitForCalls(fake, 3);
    assert.equal(sub.injected.length, 0);
    assertV2Envelope(calls3[2].payload, "session-start");
    assert.deepEqual(calls3[2].payload.evidence, {
      is_subagent: true,
      parent_session: "ses-1",
      agent_type: "subagent",
    });

    // Agent disposal sends v2 session-end.
    await harness.emit("agent/disposed", { agent });
    const calls4 = await waitForCalls(fake, 4);
    assert.deepEqual(calls4[3].argv, ["hook", "deepseek-harness", "session-end"]);
    assertV2Envelope(calls4[3].payload, "session-end");
    assert.equal(calls4[3].payload.session, "ses-1");
    assert.deepEqual(calls4[3].payload.evidence, { reason: "disposed" });

    // Plugin disposal emits exactly one idempotent instance-scoped InstanceShutdown.
    await harness.dispose();
    await harness.dispose();
    const calls5 = await waitForCalls(fake, 5);
    assert.equal(calls5.length, 5);
    assertV2Envelope(calls5[4].payload, "session-end");
    assert.equal(calls5[4].payload.instance_id, instId);
    assert.equal(calls5[4].payload.session, undefined);
    assert.deepEqual(calls5[4].payload.evidence, { scope: "instance", reason: "shutdown" });

    // Second apply(ctx) allocates a distinct instance_id.
    const harness2 = fakeCtx();
    plugin.apply(harness2.ctx);
    await harness2.emit("agent/created", { agent: makeAgent("ses-other"), source: "startup" });
    const calls6 = await waitForCalls(fake, 6);
    assert.notEqual(calls6[5].payload.instance_id, instId);
    await harness2.dispose();
  } finally {
    process.env.PATH = oldPath;
    if (oldDshHome === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = oldDshHome;
    if (oldPluginRoot === undefined) delete process.env.PLUGIN_ROOT;
    else process.env.PLUGIN_ROOT = oldPluginRoot;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("pre-tool guard emits v2 envelopes, handles deny, warn via post-execute additionalContexts, remote skip, and fail-open", async () => {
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

    // 1. Deny blocks without calling next() and sends v2 pre-tool envelope preserving relative workdir.
    let nextCalled = 0;
    const denied = await harness.waterfall(
      "tools/pre-execute",
      {
        name: "bash",
        callId: "c1",
        agent,
        arguments: { command: "rm -rf /w/demo/out", workdir: "rel/sub" },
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
    const preCalls = fake.readCalls();
    assertV2Envelope(preCalls[0].payload, "pre-tool");
    assert.equal(preCalls[0].payload.call_id, "c1");
    assert.equal(preCalls[0].payload.cwd, "/w/demo");
    assert.deepEqual(preCalls[0].payload.evidence, {
      kind: "shell",
      command: "rm -rf /w/demo/out",
      cwd: "rel/sub",
    });
    assert.deepEqual(preCalls[0].payload.harness_fields, {
      event_type: "tools/pre-execute",
      tool: "bash",
    });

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

    const existingCtx = {
      id: "downstream",
      role: "user",
      content: [{ type: "text", text: "other" }],
      source: { kind: "other" },
    };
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
    await harness.dispose();
  } finally {
    process.env.PATH = oldPath;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("tools/result emits v2 evidence for write/shell/pty/background/str_replace_editor, trims huge payloads, and forwards subagent/compaction", async () => {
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

    // Giant bash stdout preserves head AND tail (newline-snapped, no mid-URL cut) within 64 KiB.
    const preLines = "HEADER\n" + "line\n".repeat(6548);
    const straddling = "https://github.com/acme/demo/pull/123456\n";
    const midNoise = "noise\n".repeat(7000);
    const tailUrl = "https://github.com/acme/demo/pull/99\n";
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
        value: {
          kind: "foreground",
          cwd: "/w/demo",
          exitCode: 0,
          stdout: { text: preLines + straddling + midNoise + tailUrl },
        },
      },
    );

    // Background bash sets failed=true, exit_known=false, pending=true; persistent PTY failure parses exit code.
    await harness.emit(
      "tools/result",
      {
        name: "bash",
        callId: "b-bg",
        agent: parent,
        arguments: { command: "git worktree add ../wt", workdir: "rel/sub" },
      },
      {
        isError: false,
        value: { kind: "background", jobId: "j1" },
      },
    );
    await harness.emit(
      "tools/result",
      {
        name: "pwsh",
        callId: "b-pty",
        agent: parent,
        arguments: { command: "git branch feat" },
      },
      {
        isError: false,
        value: "fatal: exists\n[Command finished with exit code 128]\n",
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

    const calls = await waitForCalls(fake, 8);
    assert.deepEqual(
      calls.map((c) => c.argv[2]).sort(),
      [
        "post-compact",
        "subagent-start",
        "subagent-stop",
        "tool-after",
        "tool-after",
        "tool-after",
        "tool-after",
        "tool-after",
      ],
    );
    for (const c of calls) {
      assertV2Envelope(c.payload, c.argv[2]);
    }
    const byCallId = new Map(
      calls.filter((c) => c.argv[2] === "tool-after").map((c) => [c.payload.call_id, c]),
    );
    const writeCall = byCallId.get("w1");
    const bashCall = byCallId.get("b1");
    const bgCall = byCallId.get("b-bg");
    const ptyCall = byCallId.get("b-pty");
    const strReplaceCall = byCallId.get("s1");
    const subStart = calls.find((c) => c.argv[2] === "subagent-start");
    const subStop = calls.find((c) => c.argv[2] === "subagent-stop");

    // Verify trimmed write v2 evidence.
    assert.deepEqual(writeCall.payload.evidence, {
      kind: "file-write",
      path: "/w/demo/big.txt",
      change: "created",
      failed: false,
    });
    assert.ok(!JSON.stringify(writeCall.payload).includes("xxxx"));

    // Verify capped bash stdout kept head and tail within MAX_OUTPUT_CHARS without mid-URL cuts.
    const outText = bashCall.payload.evidence.output;
    assert.equal(bashCall.payload.evidence.exit_code, 0);
    assert.equal(bashCall.payload.evidence.failed, false);
    assert.equal(bashCall.payload.evidence.exit_known, true);
    assert.ok(outText.length <= 65_536);
    assert.ok(outText.startsWith("HEADER\n"));
    assert.ok(!outText.includes("/pull/123"), "must not cut straddling PR URL mid-number");
    assert.ok(outText.endsWith(tailUrl));

    // Verify background pending & relative workdir preserved.
    assert.deepEqual(bgCall.payload.evidence, {
      kind: "shell",
      command: "git worktree add ../wt",
      cwd: "rel/sub",
      failed: true,
      exit_known: false,
      pending: true,
    });

    // Verify persistent PTY failure trailer parsed.
    assert.equal(ptyCall.payload.evidence.exit_code, 128);
    assert.equal(ptyCall.payload.evidence.failed, true);
    assert.equal(ptyCall.payload.evidence.exit_known, true);

    // Verify str_replace_editor create trimmed file_text.
    assert.deepEqual(strReplaceCall.payload.evidence, {
      kind: "file-write",
      path: "/w/new.txt",
      change: "created",
      failed: false,
    });
    assert.ok(!JSON.stringify(strReplaceCall.payload).includes("xxxx"));

    // Verify subagent start/stop v2 envelopes.
    assert.equal(subStart.payload.session, "ses-parent");
    assert.equal(subStart.payload.cwd, "/w/demo/sub");
    assert.deepEqual(subStart.payload.evidence, {
      child: "ses-child",
      agent_type: "dsh-subagent",
    });
    assert.equal(subStop.payload.session, "ses-parent");
    assert.equal(subStop.payload.cwd, "/w/demo/sub");
    assert.deepEqual(subStop.payload.evidence, {
      child: "ses-child",
      reason: "completed",
    });

    // Wait for async post-compact injection to land.
    const deadline = Date.now() + 2000;
    while (parent.injected.length === 0 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 20));
    }
    assert.equal(parent.injected.length, 1);
    assert.equal(parent.injected[0].content[0].text, "1 tracked object after compaction");
    await harness.dispose();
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

    // Restore PATH before disposing so dispose() does not spawn a third stalled child.
    process.env.PATH = join(dir, "empty-path");
    await harness.dispose();
  } finally {
    process.env.PATH = oldPath;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("live real-brot v2 SQLite E2E: doctor, lineage, same-instance-clear, multi-instance isolation, guard, tools, pending bg, and delivery_key", async (t) => {
  const { DatabaseSync } = await import("node:sqlite");
  const brotBin = process.env.BROT_BIN || "brot";
  const verCheck = spawnSync(brotBin, ["--version", "-o", "json"], { stdio: "pipe", encoding: "utf8" });
  if (verCheck.status !== 0) {
    t.skip("brot binary not available on PATH");
    return;
  }
  const verInfo = JSON.parse(verCheck.stdout);
  if (!Array.isArray(verInfo.capabilities) || !verInfo.capabilities.includes("hook-v2")) {
    t.skip(`brot ${verInfo.version} does not advertise hook-v2 capability`);
    return;
  }

  const savedEnv = { ...process.env };
  const tmp = makeTmp("real-brot-v2");
  const root = realpathSync(tmp);
  try {
    if (isAbsolute(brotBin)) {
      process.env.PATH = `${dirname(brotBin)}:${process.env.PATH || ""}`;
    }
    const home = join(root, "home");
    const dshHome = join(home, ".dsh");
    const work = join(home, "work");
    const outside = join(home, "outside");
    const cfgHome = join(home, ".config");
    const stateHome = join(home, ".local", "state");
    const dataHome = join(home, ".local", "share");
    const dbPath = join(dataHome, "brot", "brot.db");
    const cfgFile = join(cfgHome, "brot", "brot_config.toml");
    for (const d of [home, dshHome, work, outside, cfgHome, stateHome, dataHome, dirname(cfgFile)]) {
      mkdirSync(d, { recursive: true });
    }

    const gitEnv = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", LC_ALL: "C" };
    for (const k of ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_COMMON_DIR", "GIT_OBJECT_DIRECTORY"]) {
      delete gitEnv[k];
    }
    const mustGit = (args) =>
      execFileSync(
        "git",
        ["-c", "user.name=brot-test", "-c", "user.email=brot@example.invalid", "-c", "init.defaultBranch=main", "-C", work, ...args],
        { env: gitEnv, stdio: "pipe" },
      );
    mustGit(["init", "-q", "-b", "main"]);
    writeFileSync(join(work, "README.md"), "# dsh e2e\n");
    mustGit(["add", "README.md"]);
    mustGit(["commit", "-q", "-m", "init"]);

    // Mount brot.mjs in $DSH_HOME/cordis.patch.yml so `brot doctor` detects it.
    writeFileSync(
      join(dshHome, "cordis.patch.yml"),
      `- insert:\n    - id: brot\n      name: ${join(PLUGIN_DIR, "brot.mjs")}\n`,
    );
    writeFileSync(cfgFile, '[guard]\nmode = "block"\n');

    for (const k of [
      "BROT_SESSION",
      "BROT_CONFIG",
      "XDG_CONFIG_DIRS",
      "PLUGIN_ROOT",
      "CLAUDE_CODE_SESSION_ID",
      "CODEX_THREAD_ID",
      "MUSE_SESSION_ID",
      "OPENCODE_SESSION_ID",
      "ANTIGRAVITY_CONVERSATION_ID",
      "BORG1_SESSION_ID",
      "PI_SESSION_ID",
      "DSH_SESSION_ID",
    ]) {
      delete process.env[k];
    }
    process.env.HOME = home;
    process.env.BROT_DB = dbPath;
    process.env.BROT_CONFIG = cfgFile;
    process.env.XDG_STATE_HOME = stateHome;
    process.env.XDG_CONFIG_HOME = cfgHome;
    process.env.XDG_DATA_HOME = dataHome;
    process.env.DSH_HOME = dshHome;

    const init = spawnSync(brotBin, ["doctor", "--fix", "-o", "json"], {
      cwd: work,
      env: process.env,
      encoding: "utf8",
    });
    assert.equal(init.status, 0, init.stderr);
    const dshInit = JSON.parse(init.stdout).doctor.hooks.harnesses.find((h) => h.harness === "deepseek-harness");
    assert.ok(dshInit);
    assert.equal(dshInit.declaration, "declared");
    assert.equal(dshInit.trust, "not-applicable");

    const queryDb = (fn) => {
      const db = new DatabaseSync(dbPath, { readOnly: true, timeout: 5000 });
      try {
        return fn(db);
      } finally {
        db.close();
      }
    };
    const maxEventId = () =>
      queryDb((db) => Number(db.prepare("SELECT COALESCE(MAX(id), 0) AS m FROM hook_events").get().m));
    const waitEvents = async (afterId, count, label) => {
      const deadline = Date.now() + 5000;
      while (Date.now() < deadline) {
        const rows = queryDb((db) =>
          db.prepare("SELECT harness, event, outcome FROM hook_events WHERE id > ? ORDER BY id").all(afterId),
        );
        if (rows.length >= count) return rows;
        await new Promise((r) => setTimeout(r, 15));
      }
      assert.fail(`${label}: timed out waiting for ${count} hook_events after id=${afterId}`);
    };
    const sessionRow = (sid) =>
      queryDb((db) =>
        db
          .prepare(
            "SELECT instance_id, liveness, start_source, end_reason, start_cwd, transcript_path " +
              "FROM sessions WHERE harness='deepseek-harness' AND harness_session_id=?",
          )
          .get(sid),
      );

    const agent1 = makeAgent("dsh-e2e-1", { cwd: work });
    const agentCleared = makeAgent("dsh-e2e-2", { cwd: work });
    const agentSub = makeAgent("dsh-sub-1", { cwd: work, origin: "subagent", parentSession: "dsh-e2e-2" });
    const h1 = fakeCtx({
      cwd: work,
      agents: new Map([
        ["dsh-e2e-1", agent1],
        ["dsh-e2e-2", agentCleared],
        ["dsh-sub-1", agentSub],
      ]),
    });
    const agent2 = makeAgent("dsh-inst2-a", { cwd: work });
    const h2 = fakeCtx({ cwd: work, agents: new Map([["dsh-inst2-a", agent2]]) });
    plugin.apply(h1.ctx);
    plugin.apply(h2.ctx);

    try {
      // 1. Startup records instance_id and deterministic JSONL transcript_path.
      await h1.emit("agent/created", { agent: agent1, source: "startup" });
      const row1 = sessionRow("dsh-e2e-1");
      assert.match(row1.instance_id, UUID_RE);
      assert.equal(row1.liveness, "active");
      assert.ok(row1.transcript_path.endsWith("session.v4.jsonl.zstd"));
      const inst1Id = row1.instance_id;

      // 2. Multi-instance isolation: Instance 2 duplicate startup for dsh-e2e-1 is ignored without stealing instance_id.
      const beforeDup = maxEventId();
      await h2.emit("agent/created", { agent: agent1, source: "startup" });
      const dupRows = await waitEvents(beforeDup, 1, "dup-startup");
      assert.equal(dupRows[0].outcome, "ignored");
      assert.equal(sessionRow("dsh-e2e-1").instance_id, inst1Id);

      // 3. `source: "clear"` in Instance 1 infers SQLite same-instance-clear and ends dsh-e2e-1.
      await h1.emit("agent/created", { agent: agentCleared, source: "clear" });
      assert.equal(sessionRow("dsh-e2e-1").liveness, "ended");
      assert.equal(sessionRow("dsh-e2e-1").end_reason, "clear");
      assert.equal(sessionRow("dsh-e2e-2").liveness, "active");
      assert.equal(sessionRow("dsh-e2e-2").start_source, "clear");

      // 4. Instance 2 starts its own session (rewind fork from dsh-e2e-2) with a distinct instance_id.
      const agentFork = makeAgent("dsh-inst2-a", {
        cwd: work,
        origin: "rewind",
        isSeeded: true,
        parentSession: "dsh-e2e-2",
      });
      await h2.emit("agent/created", { agent: agentFork, source: "startup" });
      assert.equal(sessionRow("dsh-inst2-a").start_source, "fork");
      assert.notEqual(sessionRow("dsh-inst2-a").instance_id, inst1Id);

      // 5. Write create registers file (update does not); str_replace_editor create registers file.
      const f1 = join(outside, "dsh-created.txt");
      const f2 = join(outside, "dsh-updated.txt");
      const f3 = join(outside, "dsh-editor.txt");
      writeFileSync(f1, "created\n");
      writeFileSync(f2, "updated\n");
      writeFileSync(f3, "editor\n");

      const bW1 = maxEventId();
      await h1.emit(
        "tools/result",
        { name: "write", callId: "w-c1", agent: agentCleared, arguments: { file_path: f1, content: "created\n" } },
        { isError: false, value: { path: f1, operation: "create" } },
      );
      await waitEvents(bW1, 1, "write-create");
      const bW2 = maxEventId();
      await h1.emit(
        "tools/result",
        { name: "write", callId: "w-u1", agent: agentCleared, arguments: { file_path: f2, content: "updated\n" } },
        { isError: false, value: { path: f2, operation: "update" } },
      );
      await waitEvents(bW2, 1, "write-update");
      const bE1 = maxEventId();
      await h1.emit(
        "tools/result",
        { name: "str_replace_editor", callId: "e-c1", agent: agentCleared, arguments: { command: "create", path: f3 } },
        { isError: false },
      );
      await waitEvents(bE1, 1, "str-replace-create");
      assert.equal(queryDb((db) => Number(db.prepare("SELECT COUNT(*) AS c FROM objects").get().c)), 2);

      // 6. Pending background bash omits delivery_key so foreground completion with the same callId registers,
      //    and a second identical foreground retry deduplicates with zero raw path leak (H1).
      mustGit(["branch", "feat-dsh-bg"]);
      const bBg = maxEventId();
      await h1.emit(
        "tools/result",
        { name: "bash", callId: "bg-same-id", agent: agentCleared, arguments: { command: "git branch feat-dsh-bg" } },
        { isError: false, value: { kind: "background", cwd: work } },
      );
      const bgRows = await waitEvents(bBg, 1, "bash-bg");
      assert.equal(bgRows[0].outcome, "ok");
      assert.equal(queryDb((db) => Number(db.prepare("SELECT COUNT(*) AS c FROM objects").get().c)), 2);

      const bFg = maxEventId();
      const fgExec = {
        name: "bash",
        callId: "bg-same-id",
        agent: agentCleared,
        arguments: { command: "git branch feat-dsh-bg" },
      };
      const fgRes = { isError: false, value: { kind: "foreground", cwd: work, exitCode: 0, stdout: { text: "" } } };
      await h1.emit("tools/result", fgExec, fgRes);
      const fgRows = await waitEvents(bFg, 1, "bash-fg");
      assert.equal(fgRows[0].outcome, "ok");
      assert.equal(queryDb((db) => Number(db.prepare("SELECT COUNT(*) AS c FROM objects").get().c)), 3);

      const bRetry = maxEventId();
      await h1.emit("tools/result", fgExec, fgRes);
      const retryRows = await waitEvents(bRetry, 1, "bash-retry");
      assert.equal(retryRows[0].outcome, "ignored");

      const dkeys = queryDb((db) =>
        db.prepare("SELECT delivery_key FROM hook_events WHERE delivery_key IS NOT NULL").all(),
      );
      assert.ok(dkeys.length >= 1);
      for (const row of dkeys) {
        assert.ok(!row.delivery_key.includes("dsh-created.txt"), `H1 leak: ${row.delivery_key}`);
        assert.ok(!row.delivery_key.includes("feat-dsh-bg"), `H1 leak: ${row.delivery_key}`);
        assert.ok(!row.delivery_key.includes(outside), `H1 leak: ${row.delivery_key}`);
      }

      // 7. Pre-tool block denies raw rm on tracked file; warn queues post-execute additionalContexts.
      const blocked = await h1.waterfall(
        "tools/pre-execute",
        { name: "bash", callId: "c-block", agent: agentCleared, arguments: { command: `rm -f ${f1}` } },
        async () => ({ kind: "allow" }),
      );
      assert.equal(blocked.kind, "deny");
      assert.match(blocked.reason, /brot object clean obj_1/);

      writeFileSync(cfgFile, '[guard]\nmode = "warn"\n');
      const allowedWarn = await h1.waterfall(
        "tools/pre-execute",
        { name: "bash", callId: "c-warn", agent: agentCleared, arguments: { command: `rm -f ${f1}` } },
        async () => ({ kind: "allow" }),
      );
      assert.deepEqual(allowedWarn, { kind: "allow" });
      const postWarn = await h1.waterfall(
        "tools/post-execute",
        { name: "bash", callId: "c-warn", agent: agentCleared },
        { isError: false },
        async () => ({ kind: "accept", additionalContexts: [] }),
      );
      assert.equal(postWarn.additionalContexts.length, 1);
      assert.match(postWarn.additionalContexts[0].content[0].text, /obj_1/);

      // 8. Subagent start/stop links parent spawned child and marks child ended.
      const bSub = maxEventId();
      await h1.emit("subagent/start", {
        parentSessionId: "dsh-e2e-2",
        id: "dsh-sub-1",
        provider: "dsh-subagent",
        runId: "r-sub-1",
      });
      await waitEvents(bSub, 1, "subagent-start");
      const bSubStop = maxEventId();
      await h1.emit("subagent/end", {
        parentSessionId: "dsh-e2e-2",
        id: "dsh-sub-1",
        provider: "dsh-subagent",
        runId: "r-sub-1",
        stopReason: "completed",
      });
      await waitEvents(bSubStop, 1, "subagent-stop");
      assert.equal(sessionRow("dsh-sub-1").liveness, "ended");

      // 9. Compaction injects post-compact context mentioning obj_1.
      await h1.emit("session/event", agentCleared.session, { type: "compaction/end", data: {} });
      const deadline = Date.now() + 3000;
      while (agentCleared.injected.length === 0 && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 25));
      }
      assert.equal(agentCleared.injected.length, 1);
      assert.match(agentCleared.injected[0].content[0].text, /obj_1/);

      // 10. Disposing Instance 2 ends ONLY Instance 2's dsh-inst2-a via InstanceShutdown.
      await h2.dispose();
      assert.equal(sessionRow("dsh-inst2-a").liveness, "ended");
      assert.equal(sessionRow("dsh-e2e-2").liveness, "active");

      // 11. agent/disposed marks dsh-e2e-2 ended with reason="disposed".
      const bDisp = maxEventId();
      await h1.emit("agent/disposed", { agent: agentCleared });
      await waitEvents(bDisp, 1, "agent-disposed");
      assert.equal(sessionRow("dsh-e2e-2").liveness, "ended");
      assert.equal(sessionRow("dsh-e2e-2").end_reason, "disposed");

      // Verify links recorded cleanly.
      const links = queryDb((db) =>
        db
          .prepare(
            "SELECT s1.harness_session_id AS src, s2.harness_session_id AS dst, l.kind, l.link_source, l.rule " +
              "FROM session_links l JOIN sessions s1 ON s1.id=l.src JOIN sessions s2 ON s2.id=l.dst ORDER BY src, kind",
          )
          .all(),
      );
      assert.deepEqual(
        links.map((l) => [l.src, l.dst, l.kind, l.link_source, l.rule]),
        [
          ["dsh-e2e-2", "dsh-e2e-1", "continues", "inferred", "same-instance-clear"],
          ["dsh-e2e-2", "dsh-sub-1", "spawned", "hook", "payload.parentSessionId"],
          ["dsh-inst2-a", "dsh-e2e-2", "forked_from", "hook", "payload.forkedFrom"],
        ],
      );

      // Verify brot doctor sees deepseek-harness declared with zero errors and matching plugin_version.
      const doc = spawnSync(brotBin, ["doctor", "-o", "json"], {
        cwd: work,
        env: process.env,
        encoding: "utf8",
      });
      assert.equal(doc.status, 0, doc.stderr);
      const dsh = JSON.parse(doc.stdout).doctor.hooks.harnesses.find((h) => h.harness === "deepseek-harness");
      assert.ok(dsh, "doctor must report deepseek-harness");
      assert.equal(dsh.declaration, "declared");
      assert.equal(dsh.trust, "not-applicable");
      assert.ok(dsh.events >= 10, `expected >= 10 events, got ${dsh.events}`);
      assert.equal(dsh.errors, 0);
      const expectedVersion = JSON.parse(readFileSync(join(PLUGIN_DIR, "package.json"), "utf8")).version;
      assert.equal(dsh.plugin_version, expectedVersion);
    } finally {
      await h1.dispose();
      await h2.dispose();
    }
  } finally {
    for (const k of Object.keys(process.env)) {
      if (!(k in savedEnv)) delete process.env[k];
    }
    Object.assign(process.env, savedEnv);
    rmSync(tmp, { recursive: true, force: true });
  }
});
