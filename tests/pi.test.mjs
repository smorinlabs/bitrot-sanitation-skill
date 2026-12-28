// node --test tests/pi.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import piDefault, { createBrotExtension, fitPayloadToByteLimit } from "../plugins/brot/pi/brot.ts";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const EXT_PATH = join(ROOT, "plugins/brot/pi/brot.ts");
const PKG_PATH = join(ROOT, "plugins/brot/package.json");
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function makeHarness(runner) {
  const handlers = new Map();
  const api = {
    on(name, fn) {
      handlers.set(name, fn);
    },
  };
  createBrotExtension(runner)(api);
  return {
    async emit(name, event, ctx) {
      const fn = handlers.get(name);
      assert.ok(fn, `expected handler for ${name}`);
      return await fn(event, ctx);
    },
    handlers,
  };
}

function fakeCtx(opts = {}) {
  const sessionId = "sessionId" in opts ? opts.sessionId : "s1";
  const sessionFile = "sessionFile" in opts ? opts.sessionFile : "/tmp/s1.jsonl";
  const header = "header" in opts ? opts.header : null;
  const cwd = "cwd" in opts ? opts.cwd : "/w/demo";
  return {
    cwd,
    sessionManager: {
      getSessionId: () => sessionId,
      getSessionFile: () => sessionFile,
      getHeader: () => header,
    },
  };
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

test("extension source uses literal spawn form recognized by brot doctor and valid package manifest", () => {
  const src = readFileSync(EXT_PATH, "utf8");
  assert.match(src, /spawn\(\s*"brot"\s*,\s*\[\s*"hook"\s*,\s*"pi"\s*,\s*event\s*\]/);
  const pkg = JSON.parse(readFileSync(PKG_PATH, "utf8"));
  assert.deepEqual(pkg.pi.extensions, ["./pi/brot.ts"]);
  assert.deepEqual(pkg.pi.skills, ["./skills"]);
});

test("session_start emits v2 envelopes for startup, /new, /fork, CLI --fork, reload, and distinct instance_ids", async () => {
  const dir = mkdtempSync(join(tmpdir(), "brot-pi-test-"));
  try {
    const parentFile = join(dir, "parent.jsonl");
    writeFileSync(
      parentFile,
      JSON.stringify({ type: "session", version: 3, id: "parent-uuid", cwd: "/w/demo" }) +
        '\n{"type":"message","id":"m1"}\n',
    );

    const calls = [];
    const h = makeHarness(async (event, payload, wait) => {
      calls.push({ event, payload, wait });
      return event === "session-start" ? '{"context":"2 blockers cleared"}\n' : "";
    });

    // Normal startup
    const s1File = join(dir, "s1.jsonl");
    const ctx1 = fakeCtx({ sessionId: "s1", sessionFile: s1File });
    await h.emit("session_start", { type: "session_start", reason: "startup" }, ctx1);
    assert.equal(calls[0].event, "session-start");
    assert.equal(calls[0].wait, true);
    assertV2Envelope(calls[0].payload, "session-start");
    const instId = calls[0].payload.instance_id;
    assert.equal(calls[0].payload.session, "s1");
    assert.equal(calls[0].payload.cwd, "/w/demo");
    assert.deepEqual(calls[0].payload.evidence, {
      source: "startup",
      transcript: s1File,
    });
    assert.deepEqual(calls[0].payload.harness_fields, {
      event_type: "session_start",
      reason: "startup",
    });

    // Non-mutating context injection fires once and returns undefined afterwards.
    const msg = { role: "user", content: "hi" };
    const injected = await h.emit("context", { type: "context", messages: [msg] }, ctx1);
    assert.equal(injected.messages.length, 2);
    assert.equal(injected.messages[0], msg);
    assert.equal(injected.messages[1].role, "custom");
    assert.equal(injected.messages[1].customType, "brot");
    assert.equal(injected.messages[1].content, "2 blockers cleared");
    assert.equal(injected.messages[1].display, false);
    assert.equal(await h.emit("context", { type: "context", messages: [msg] }, ctx1), undefined);

    // Interactive /new maps reason="new" -> source="clear" and forwards cleared_from from previousSessionFile.
    const ctx2 = fakeCtx({ sessionId: "s2", sessionFile: join(dir, "s2.jsonl") });
    await h.emit(
      "session_start",
      { type: "session_start", reason: "new", previousSessionFile: parentFile },
      ctx2,
    );
    assertV2Envelope(calls[1].payload, "session-start");
    assert.equal(calls[1].payload.instance_id, instId);
    assert.equal(calls[1].payload.evidence.source, "clear");
    assert.equal(calls[1].payload.evidence.cleared_from, "parent-uuid");
    assert.equal(calls[1].payload.evidence.forked_from, undefined);
    assert.equal(calls[1].payload.harness_fields.reason, "new");

    // Interactive /new without previousSessionFile leaves cleared_from absent so SQLite can run same-instance-clear.
    const ctx2b = fakeCtx({ sessionId: "s2b", sessionFile: undefined });
    await h.emit("session_start", { type: "session_start", reason: "new" }, ctx2b);
    assert.equal(calls[2].payload.evidence.source, "clear");
    assert.equal(calls[2].payload.evidence.cleared_from, undefined);
    assert.equal(calls[2].payload.evidence.transcript, undefined);

    // Interactive /fork reads forked_from from header.parentSession.
    const ctx3 = fakeCtx({
      sessionId: "s3",
      sessionFile: join(dir, "s3.jsonl"),
      header: { type: "session", id: "s3", parentSession: parentFile },
    });
    await h.emit(
      "session_start",
      { type: "session_start", reason: "fork", previousSessionFile: parentFile },
      ctx3,
    );
    assert.equal(calls[3].payload.evidence.source, "fork");
    assert.equal(calls[3].payload.evidence.forked_from, "parent-uuid");
    assert.equal(calls[3].payload.evidence.cleared_from, undefined);

    // CLI `pi --fork <file>` emits reason: "startup" with header.parentSession -> source="fork".
    const ctx4 = fakeCtx({
      sessionId: "s4",
      sessionFile: join(dir, "s4.jsonl"),
      header: { type: "session", id: "s4", parentSession: parentFile },
    });
    await h.emit("session_start", { type: "session_start", reason: "startup" }, ctx4);
    assert.equal(calls[4].payload.evidence.source, "fork");
    assert.equal(calls[4].payload.evidence.forked_from, "parent-uuid");
    assert.equal(calls[4].payload.harness_fields.reason, "startup");

    // Reload and resume map to source="resume"; relative paths are dropped.
    const ctx5 = fakeCtx({ sessionId: "s5", sessionFile: "rel.jsonl", cwd: "rel/dir" });
    await h.emit("session_start", { type: "session_start", reason: "reload" }, ctx5);
    assert.equal(calls[5].payload.evidence.source, "resume");
    assert.equal(calls[5].payload.cwd, undefined);
    assert.equal(calls[5].payload.evidence.transcript, undefined);

    // Distinct extension instances allocate distinct instance_id UUIDs.
    const callsB = [];
    const hB = makeHarness(async (event, payload) => {
      callsB.push({ event, payload });
      return "";
    });
    await hB.emit("session_start", { type: "session_start", reason: "startup" }, ctx1);
    assertV2Envelope(callsB[0].payload, "session-start");
    assert.notEqual(callsB[0].payload.instance_id, instId);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("tool_call runs v2 pre-tool only for bash, blocks on deny, queues bounded warn, and fails open", async () => {
  const calls = [];
  let stdout = "";
  const h = makeHarness(async (event, payload, wait) => {
    calls.push({ event, payload, wait });
    if (event === "session-start") return '{"context":"initial reminder"}\n';
    if (event === "pre-tool") return stdout;
    return "";
  });

  const ctx = fakeCtx({ sessionId: "g1" });
  await h.emit("session_start", { type: "session_start", reason: "startup" }, ctx);

  // Non-bash tools do not spawn brot.
  assert.equal(
    await h.emit("tool_call", { type: "tool_call", toolName: "read", input: { path: "a" } }, ctx),
    undefined,
  );
  assert.equal(
    await h.emit(
      "tool_call",
      { type: "tool_call", toolName: "powershell", input: { command: "Remove-Item a" } },
      ctx,
    ),
    undefined,
  );
  assert.equal(calls.length, 1);

  // Deny blocks execution with reason and sends v2 pre-tool envelope.
  stdout = '{"decision":"deny","reason":"tracked object obj_1; run brot object clean obj_1"}\n';
  const blocked = await h.emit(
    "tool_call",
    { type: "tool_call", toolName: "bash", toolCallId: "tc1", input: { command: "rm -rf /w/a" } },
    ctx,
  );
  assert.deepEqual(blocked, {
    block: true,
    reason: "tracked object obj_1; run brot object clean obj_1",
  });
  assertV2Envelope(calls[1].payload, "pre-tool");
  assert.equal(calls[1].payload.session, "g1");
  assert.equal(calls[1].payload.call_id, "tc1");
  assert.equal(calls[1].payload.cwd, "/w/demo");
  assert.deepEqual(calls[1].payload.evidence, {
    kind: "shell",
    command: "rm -rf /w/a",
    transcript: "/tmp/s1.jsonl",
  });

  // Warn does not block and appends to pending context without losing prior session-start context.
  stdout = '{"decision":"warn","reason":"guard warn","context":"warn: tracked object obj_2"}\n';
  const warned = await h.emit(
    "tool_call",
    { type: "tool_call", toolName: "bash", toolCallId: "tc2", input: { command: "rm /w/b" } },
    ctx,
  );
  assert.equal(warned, undefined);
  const res = await h.emit("context", { type: "context", messages: [] }, ctx);
  assert.equal(res.messages[0].content, "initial reminder\nwarn: tracked object obj_2");

  // Pending context queue caps item count (max 4) and truncates on valid UTF-8 boundaries (8192 B).
  const bigEmoji = "a" + "😀".repeat(3000);
  stdout = JSON.stringify({ decision: "warn", context: bigEmoji }) + "\n";
  await h.emit("tool_call", { type: "tool_call", toolName: "bash", input: { command: "rm /w/e" } }, ctx);
  const emojiCtx = await h.emit("context", { type: "context", messages: [] }, ctx);
  const injected = emojiCtx.messages[0].content;
  assert.equal(Buffer.byteLength(injected, "utf8"), 8189);
  assert.ok(!injected.includes("\uFFFD"));

  stdout = '{"decision":"warn","context":"line"}\n';
  for (let i = 0; i < 6; i += 1) {
    await h.emit("tool_call", { type: "tool_call", toolName: "bash", input: { command: "rm /w/q" } }, ctx);
  }
  const capped = await h.emit("context", { type: "context", messages: [] }, ctx);
  assert.equal(capped.messages[0].content.split("\n").length, 4);

  // Malformed / unknown / empty output fails open.
  for (const out of ["", "not json\n", "[]\n", '{"decision":"allow"}\n']) {
    stdout = out;
    assert.equal(
      await h.emit(
        "tool_call",
        { type: "tool_call", toolName: "bash", input: { command: "rm /w/c" } },
        ctx,
      ),
      undefined,
    );
  }
});

test("tool_result trims write content, fails closed on missing bash status, bounds head+tail output, and session_compact strips compactionEntry", async () => {
  const calls = [];
  const h = makeHarness(async (event, payload, wait) => {
    calls.push({ event, payload, wait });
    if (event === "post-compact") return '{"context":"1 tracked object after compaction"}\n';
    return "";
  });

  const ctx = fakeCtx({ sessionId: "t1" });

  // Untracked tools produce zero hook calls.
  await h.emit("tool_result", { type: "tool_result", toolName: "read", input: { path: "a" } }, ctx);
  await h.emit(
    "tool_result",
    { type: "tool_result", toolName: "powershell", input: { command: "ls" }, isError: false },
    ctx,
  );
  assert.equal(calls.length, 0);

  // Huge write content is stripped; v2 evidence carries kind="file-write", path, change="unknown", failed.
  await h.emit(
    "tool_result",
    {
      type: "tool_result",
      toolName: "write",
      toolCallId: "w1",
      input: { path: "/w/demo/big.txt", content: "x".repeat(2_000_000) },
      isError: false,
    },
    ctx,
  );
  assertV2Envelope(calls[0].payload, "post-tool-use");
  assert.equal(calls[0].payload.call_id, "w1");
  assert.deepEqual(calls[0].payload.evidence, {
    kind: "file-write",
    path: "/w/demo/big.txt",
    change: "unknown",
    failed: false,
    transcript: "/tmp/s1.jsonl",
  });
  assert.ok(!JSON.stringify(calls[0].payload).includes("xxxx"));

  // Bash output preserves head + tail (newline-snapped) within 64 KiB chars without splitting surrogates.
  const preLines = "line\n".repeat(6548);
  const straddlingUrl = "https://github.com/acme/repo/pull/123456\n";
  const midNoise = "noise\n".repeat(7000);
  const tailPr = "https://github.com/acme/repo/pull/999\n";
  await h.emit(
    "tool_result",
    {
      type: "tool_result",
      toolName: "bash",
      toolCallId: "b1",
      input: { command: "gh pr create --fill" },
      isError: false,
      structuredContent: { output: preLines + straddlingUrl + midNoise + tailPr, exit_code: 0 },
    },
    ctx,
  );
  assertV2Envelope(calls[1].payload, "post-tool-use");
  assert.equal(calls[1].payload.call_id, "b1");
  assert.equal(calls[1].payload.evidence.kind, "shell");
  assert.equal(calls[1].payload.evidence.exit_code, 0);
  assert.equal(calls[1].payload.evidence.failed, false);
  assert.equal(calls[1].payload.evidence.exit_known, true);
  assert.ok(calls[1].payload.evidence.output.length <= 65_536);
  assert.ok(!calls[1].payload.evidence.output.includes("/pull/123"), "must not cut straddling PR URL");
  assert.ok(calls[1].payload.evidence.output.endsWith(tailPr), "must preserve trailing PR URL");

  // Missing both isError and exit_code fails closed (failed=true, exit_known=false).
  await h.emit(
    "tool_result",
    {
      type: "tool_result",
      toolName: "bash",
      toolCallId: "b-unknown",
      input: { command: "git branch x" },
    },
    ctx,
  );
  assert.equal(calls[2].payload.evidence.failed, true);
  assert.equal(calls[2].payload.evidence.exit_known, false);

  // session_compact strips compactionEntry and queues post-compact context.
  await h.emit(
    "session_compact",
    {
      type: "session_compact",
      reason: "threshold",
      willRetry: true,
      compactionEntry: { summary: "huge", systemMessage: "y".repeat(2_000_000) },
    },
    ctx,
  );
  assertV2Envelope(calls[3].payload, "post-compact");
  assert.equal(calls[3].payload.harness_fields.reason, "threshold");
  assert.equal(calls[3].payload.harness_fields.will_retry, true);
  assert.ok(!JSON.stringify(calls[3].payload).includes("yyyy"));

  const injected = await h.emit("context", { type: "context", messages: [] }, ctx);
  assert.equal(injected.messages[0].content, "1 tracked object after compaction");

  // session_shutdown with reason="reload" sets keep_alive=true; reason="quit" sends session-end.
  await h.emit("session_shutdown", { type: "session_shutdown", reason: "reload" }, ctx);
  assertV2Envelope(calls[4].payload, "session-end");
  assert.equal(calls[4].payload.evidence.reason, "reload");
  assert.equal(calls[4].payload.evidence.keep_alive, true);

  await h.emit("session_shutdown", { type: "session_shutdown", reason: "quit" }, ctx);
  assertV2Envelope(calls[5].payload, "session-end");
  assert.equal(calls[5].payload.evidence.reason, "quit");
  assert.equal(calls[5].payload.evidence.keep_alive, undefined);

  // Sessionless non-reload shutdown after seeing a session emits instance-scoped InstanceShutdown.
  const emptyCtx = fakeCtx({ sessionId: undefined, sessionFile: undefined });
  await h.emit("session_shutdown", { type: "session_shutdown", reason: "quit" }, emptyCtx);
  assertV2Envelope(calls[6].payload, "session-end");
  assert.equal(calls[6].payload.session, undefined);
  assert.deepEqual(calls[6].payload.evidence, { scope: "instance", reason: "quit" });

  // Sessionless reload shutdown does not emit InstanceShutdown.
  const beforeReload = calls.length;
  await h.emit("session_shutdown", { type: "session_shutdown", reason: "reload" }, emptyCtx);
  assert.equal(calls.length, beforeReload);
});

test("default spawn path sets PLUGIN_ROOT, closes stdin, caps stdout, and fails open when brot is missing", async () => {
  const dir = mkdtempSync(join(tmpdir(), "brot-pi-spawn-"));
  const oldPath = process.env.PATH;
  const oldRoot = process.env.PLUGIN_ROOT;
  try {
    const capture = join(dir, "capture.json");
    const fakeBrot = join(dir, "brot");
    writeFileSync(
      fakeBrot,
      `#!/usr/bin/env node
const fs = require("node:fs");
let stdin = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (d) => (stdin += d));
process.stdin.on("end", () => {
  fs.writeFileSync(${JSON.stringify(capture)}, JSON.stringify({
    argv: process.argv.slice(2),
    pluginRoot: process.env.PLUGIN_ROOT,
    payload: JSON.parse(stdin),
  }));
  if (process.argv[4] === "session-start") {
    process.stdout.write('{"context":"spawned ok"}\\n');
  }
});
`,
    );
    chmodSync(fakeBrot, 0o755);

    delete process.env.PLUGIN_ROOT;
    process.env.PATH = `${dir}:${oldPath ?? ""}`;

    const handlers = new Map();
    piDefault({ on: (n, f) => handlers.set(n, f) });
    const ctx = fakeCtx({ sessionId: "spawn-1" });
    await handlers.get("session_start")({ type: "session_start", reason: "startup" }, ctx);

    const rec = JSON.parse(readFileSync(capture, "utf8"));
    assert.deepEqual(rec.argv, ["hook", "pi", "session-start"]);
    assert.equal(rec.pluginRoot, join(ROOT, "plugins/brot"));
    assertV2Envelope(rec.payload, "session-start");
    assert.equal(rec.payload.session, "spawn-1");

    const injected = handlers.get("context")({ type: "context", messages: [] }, ctx);
    assert.equal(injected.messages[0].content, "spawned ok");

    // Missing brot on PATH fails open silently.
    process.env.PATH = "/nonexistent";
    await handlers.get("session_start")({ type: "session_start", reason: "startup" }, ctx);
    assert.equal(
      await handlers.get("tool_call")(
        { type: "tool_call", toolName: "bash", input: { command: "rm -rf /w/a" } },
        ctx,
      ),
      undefined,
    );
    await handlers.get("session_shutdown")({ type: "session_shutdown", reason: "quit" }, ctx);
  } finally {
    process.env.PATH = oldPath;
    if (oldRoot === undefined) delete process.env.PLUGIN_ROOT;
    else process.env.PLUGIN_ROOT = oldRoot;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("serialized payload budget trims optional v2 evidence.output without truncating command or splitting surrogate pairs", async () => {
  const MAX_BYTES = 1024 * 1024;
  const calls = [];
  const h = makeHarness(async (event, payload) => {
    calls.push({ event, payload });
    return "";
  });
  const ctx = fakeCtx({ sessionId: "bytes-1" });

  // Control characters expand 6x in JSON (\u0001); 65,536 output chars + 120,000 command chars exceeds 1 MiB.
  const hugeCmd = "printf '\\001' # " + "\u0001".repeat(120_000);
  const ctrlOutput = "\u0001".repeat(65_536);
  await h.emit(
    "tool_result",
    {
      type: "tool_result",
      toolName: "bash",
      toolCallId: "b-ctrl",
      input: { command: hugeCmd },
      isError: false,
      structuredContent: { output: ctrlOutput, exit_code: 0 },
    },
    ctx,
  );
  assert.equal(calls.length, 1);
  assert.equal(calls[0].payload.evidence.command, hugeCmd, "command must never be truncated");
  assert.ok(
    typeof calls[0].payload.evidence.output === "string" && calls[0].payload.evidence.output.length > 0,
  );
  assert.ok(calls[0].payload.evidence.output.length < ctrlOutput.length);
  const serializedBytes = Buffer.byteLength(JSON.stringify(calls[0].payload), "utf8");
  assert.ok(serializedBytes <= MAX_BYTES, `expected <= ${MAX_BYTES}, got ${serializedBytes}`);

  // When command alone already exceeds the byte budget, optional output is omitted while command stays intact.
  const giantCmd = "echo " + "\u0001".repeat(200_000);
  const dropped = fitPayloadToByteLimit({
    v: 2,
    session: "bytes-1",
    instance_id: "00000000-0000-4000-8000-000000000001",
    event: "post-tool-use",
    evidence: { kind: "shell", command: giantCmd, output: "some output" },
    harness_fields: { tool: "bash" },
  });
  assert.equal(dropped.evidence.command, giantCmd);
  assert.equal("output" in dropped.evidence, false);

  // Surrogate pairs (emoji) are never split when trimming to a byte budget.
  const emojiOut = "🚀".repeat(500);
  const fitted = fitPayloadToByteLimit(
    {
      v: 2,
      session: "s",
      instance_id: "i",
      event: "post-tool-use",
      evidence: { kind: "shell", command: "ls", output: emojiOut },
      harness_fields: {},
    },
    241,
  );
  assert.ok(Buffer.byteLength(JSON.stringify(fitted), "utf8") <= 241);
  assert.equal(fitted.evidence.output.length % 2, 0, "surrogate pair must not be split");
  assert.equal(Buffer.from(fitted.evidence.output, "utf8").toString("utf8"), fitted.evidence.output);
});

test("session_shutdown bounds combined flush and session-end under 1 s (NF-01) while allowing fast runs to finish", async () => {
  // 1. Stalled in-flight post-tool-use + fast session-end: session-end still runs and total stays < 1 s.
  let endCalled = false;
  let endTimeoutSeen;
  const h1 = makeHarness(async (event, _payload, _wait, _env, timeoutMs) => {
    if (event === "post-tool-use") {
      return await new Promise(() => {}); // never resolves
    }
    if (event === "session-end") {
      endCalled = true;
      endTimeoutSeen = timeoutMs;
      return "";
    }
    return "";
  });
  const ctx = fakeCtx({ sessionId: "sd-1" });
  await h1.emit(
    "tool_result",
    { type: "tool_result", toolName: "bash", input: { command: "echo hi" }, isError: false },
    ctx,
  );
  const t0 = Date.now();
  await h1.emit("session_shutdown", { type: "session_shutdown", reason: "quit" }, ctx);
  const elapsed1 = Date.now() - t0;
  assert.equal(endCalled, true, "session-end must still run after flush budget expires");
  assert.ok(endTimeoutSeen !== undefined && endTimeoutSeen > 0 && endTimeoutSeen < 1000);
  assert.ok(elapsed1 < 1000, `expected < 1000 ms, took ${elapsed1} ms`);

  // 2. Real-spawn stalled post-tool-use + stalled session-end (SIGTERM-ignoring) stays < 1 s and terminates child.
  const dir = mkdtempSync(join(tmpdir(), "brot-pi-shutdown-"));
  const oldPath = process.env.PATH;
  const pidFile = join(dir, "stalled.pid");
  try {
    const slowBrot = join(dir, "brot");
    writeFileSync(
      slowBrot,
      `#!/usr/bin/env node
const fs = require("node:fs");
process.on("SIGTERM", () => {});
fs.appendFileSync(${JSON.stringify(pidFile)}, process.pid + "\\n");
setTimeout(() => {}, 5000);
`,
    );
    chmodSync(slowBrot, 0o755);
    process.env.PATH = `${dir}:${oldPath ?? ""}`;

    const handlers = new Map();
    piDefault({ on: (n, f) => handlers.set(n, f) });
    handlers.get("tool_result")(
      { type: "tool_result", toolName: "bash", input: { command: "echo slow" }, isError: false },
      ctx,
    );
    const t1 = Date.now();
    await handlers.get("session_shutdown")({ type: "session_shutdown", reason: "quit" }, ctx);
    const elapsed2 = Date.now() - t1;
    assert.ok(elapsed2 < 1000, `expected combined shutdown < 1000 ms, took ${elapsed2} ms`);

    // Allow SIGKILL grace window to reap stalled children cleanly.
    const pids = readFileSync(pidFile, "utf8")
      .trim()
      .split("\n")
      .map((n) => Number(n))
      .filter((n) => Number.isInteger(n) && n > 0);
    const killDeadline = Date.now() + 2000;
    for (const pid of pids) {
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
    }
  } finally {
    process.env.PATH = oldPath;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("live real-brot v2 SQLite E2E: doctor, lineage, same-instance-clear, multi-instance isolation, guard, compact, and delivery_key", async (t) => {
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
  const tmp = mkdtempSync(join(tmpdir(), "brot-pi-v2-e2e-"));
  const root = realpathSync(tmp);
  try {
    if (isAbsolute(brotBin)) {
      process.env.PATH = `${dirname(brotBin)}:${process.env.PATH || ""}`;
    }
    const home = join(root, "home");
    const cfgHome = join(home, ".config");
    const stateHome = join(home, ".local", "state");
    const dataHome = join(home, ".local", "share");
    const piAgentDir = join(home, ".pi", "agent");
    const piExtDir = join(piAgentDir, "extensions");
    const repo = join(home, "repo");
    const scratch = join(home, "scratch");
    const dbPath = join(dataHome, "brot", "brot.db");
    const cfgFile = join(cfgHome, "brot", "brot_config.toml");
    for (const d of [home, cfgHome, stateHome, dataHome, piExtDir, repo, scratch, dirname(cfgFile)]) {
      mkdirSync(d, { recursive: true });
    }
    symlinkSync(EXT_PATH, join(piExtDir, "brot.ts"));

    const gitEnv = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", LC_ALL: "C" };
    for (const k of ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_COMMON_DIR", "GIT_OBJECT_DIRECTORY"]) {
      delete gitEnv[k];
    }
    const mustGit = (args) =>
      execFileSync(
        "git",
        ["-c", "user.name=brot-test", "-c", "user.email=brot@example.invalid", "-c", "init.defaultBranch=main", "-C", repo, ...args],
        { env: gitEnv, stdio: "pipe" },
      );
    mustGit(["init", "-q", "-b", "main"]);
    writeFileSync(join(repo, "README.md"), "# pi e2e\n");
    mustGit(["add", "README.md"]);
    mustGit(["commit", "-q", "-m", "init"]);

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
    process.env.XDG_CONFIG_HOME = cfgHome;
    process.env.XDG_STATE_HOME = stateHome;
    process.env.XDG_DATA_HOME = dataHome;
    process.env.PI_CODING_AGENT_DIR = piAgentDir;
    process.env.BROT_DB = dbPath;
    process.env.BROT_CONFIG = cfgFile;
    writeFileSync(cfgFile, '[guard]\nmode = "block"\n');

    const init = spawnSync(brotBin, ["doctor", "--fix", "-o", "json"], {
      cwd: repo,
      env: process.env,
      encoding: "utf8",
    });
    assert.equal(init.status, 0, `brot doctor --fix failed: ${init.stderr}`);
    const initDoc = JSON.parse(init.stdout);
    const piHookInit = (initDoc.doctor?.hooks?.harnesses || []).find((h) => h.harness === "pi");
    assert.ok(piHookInit, `expected pi entry in doctor report: ${init.stdout}`);
    assert.equal(piHookInit.declaration, "declared");
    assert.equal(piHookInit.trust, "not-applicable");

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
              "FROM sessions WHERE harness='pi' AND harness_session_id=?",
          )
          .get(sid),
      );

    const h1 = makeHarness();
    const h2 = makeHarness();

    const s1File = join(home, "pi-s1.jsonl");
    writeFileSync(s1File, JSON.stringify({ type: "session", version: 3, id: "pi-s1", cwd: repo }) + "\n");
    const ctx1 = fakeCtx({ sessionId: "pi-s1", sessionFile: s1File, cwd: repo });

    // 1. Startup records instance_id and transcript_path.
    await h1.emit("session_start", { type: "session_start", reason: "startup" }, ctx1);
    const row1 = sessionRow("pi-s1");
    assert.match(row1.instance_id, UUID_RE);
    assert.equal(row1.liveness, "active");
    assert.equal(row1.start_source, "startup");
    assert.equal(row1.transcript_path, s1File);
    const inst1Id = row1.instance_id;

    // 2. Multi-instance isolation: Instance 2 startup for Instance 1's active session is ignored.
    const beforeDup = maxEventId();
    await h2.emit("session_start", { type: "session_start", reason: "startup" }, ctx1);
    const dupRows = await waitEvents(beforeDup, 1, "dup-startup");
    assert.equal(dupRows[0].outcome, "ignored");
    assert.equal(sessionRow("pi-s1").instance_id, inst1Id);

    // 3. `/new` without previousSessionFile infers same-instance-clear in SQLite and ends pi-s1.
    const s2File = join(home, "pi-s2.jsonl");
    writeFileSync(s2File, JSON.stringify({ type: "session", version: 3, id: "pi-s2", cwd: repo }) + "\n");
    const ctx2 = fakeCtx({ sessionId: "pi-s2", sessionFile: s2File, cwd: repo });
    await h1.emit("session_start", { type: "session_start", reason: "new" }, ctx2);
    assert.equal(sessionRow("pi-s1").liveness, "ended");
    assert.equal(sessionRow("pi-s1").end_reason, "clear");
    assert.equal(sessionRow("pi-s2").liveness, "active");
    assert.equal(sessionRow("pi-s2").start_source, "clear");
    assert.equal(sessionRow("pi-s2").instance_id, inst1Id);

    // 4. `/new` with previousSessionFile records hook-attributed payload.clearedFrom link.
    await h1.emit("session_shutdown", { type: "session_shutdown", reason: "new" }, ctx2);
    assert.equal(sessionRow("pi-s2").liveness, "ended");
    const ctx3 = fakeCtx({ sessionId: "pi-s3", sessionFile: join(home, "pi-s3.jsonl"), cwd: repo });
    await h1.emit("session_start", { type: "session_start", reason: "new", previousSessionFile: s2File }, ctx3);
    assert.equal(sessionRow("pi-s3").liveness, "active");

    // 5. CLI `--fork` records hook-attributed forked_from link.
    const ctxFork = fakeCtx({
      sessionId: "pi-fork",
      sessionFile: join(home, "pi-fork.jsonl"),
      header: { type: "session", id: "pi-fork", parentSession: s2File },
      cwd: repo,
    });
    await h2.emit("session_start", { type: "session_start", reason: "startup" }, ctxFork);
    assert.equal(sessionRow("pi-fork").start_source, "fork");
    assert.notEqual(sessionRow("pi-fork").instance_id, inst1Id);

    const links = queryDb((db) =>
      db
        .prepare(
          "SELECT s1.harness_session_id AS src, s2.harness_session_id AS dst, l.kind, l.link_source, l.rule " +
            "FROM session_links l JOIN sessions s1 ON s1.id=l.src JOIN sessions s2 ON s2.id=l.dst ORDER BY src",
        )
        .all(),
    );
    assert.deepEqual(
      links.map((l) => [l.src, l.dst, l.kind, l.link_source, l.rule]),
      [
        ["pi-fork", "pi-s2", "forked_from", "hook", "payload.forkedFrom"],
        ["pi-s2", "pi-s1", "continues", "inferred", "same-instance-clear"],
        ["pi-s3", "pi-s2", "continues", "hook", "payload.clearedFrom"],
      ],
    );

    // 6. Bash branch registration + v2 delivery_key exact-once dedup + H1 zero raw path leak.
    mustGit(["branch", "feat-pi-v2"]);
    const beforeBash = maxEventId();
    const bashEvent = {
      type: "tool_result",
      toolName: "bash",
      toolCallId: "pi-call-1",
      input: { command: "git branch feat-pi-v2" },
      isError: false,
      structuredContent: { output: "", exit_code: 0 },
    };
    await h1.emit("tool_result", bashEvent, ctx3);
    const bashRows1 = await waitEvents(beforeBash, 1, "bash-1");
    assert.equal(bashRows1[0].outcome, "ok");

    const beforeRetry = maxEventId();
    await h1.emit("tool_result", bashEvent, ctx3);
    const bashRows2 = await waitEvents(beforeRetry, 1, "bash-retry");
    assert.equal(bashRows2[0].outcome, "ignored");

    const objCount = queryDb((db) => Number(db.prepare("SELECT COUNT(*) AS c FROM objects").get().c));
    assert.equal(objCount, 1);
    const dkeys = queryDb((db) =>
      db.prepare("SELECT delivery_key FROM hook_events WHERE delivery_key IS NOT NULL").all(),
    );
    assert.ok(dkeys.length >= 1);
    for (const row of dkeys) {
      assert.ok(!row.delivery_key.includes("feat-pi-v2"), `H1 leak: ${row.delivery_key}`);
      assert.ok(!row.delivery_key.includes(repo), `H1 leak: ${row.delivery_key}`);
    }

    // 7. Write tool maps to Unknown (registers nothing per D5); isError=true is ignored.
    const scratchFile = join(scratch, "pi-note.txt");
    writeFileSync(scratchFile, "hello\n");
    const beforeWrite = maxEventId();
    await h1.emit(
      "tool_result",
      {
        type: "tool_result",
        toolName: "write",
        toolCallId: "pi-w-1",
        input: { path: scratchFile, content: "hello\n" },
        isError: false,
      },
      ctx3,
    );
    const writeRows = await waitEvents(beforeWrite, 1, "write-ok");
    assert.equal(writeRows[0].outcome, "ok");
    assert.equal(queryDb((db) => Number(db.prepare("SELECT COUNT(*) AS c FROM objects").get().c)), 1);

    const beforeWriteFail = maxEventId();
    await h1.emit(
      "tool_result",
      {
        type: "tool_result",
        toolName: "write",
        toolCallId: "pi-w-fail",
        input: { path: scratchFile, content: "hello\n" },
        isError: true,
      },
      ctx3,
    );
    const writeFailRows = await waitEvents(beforeWriteFail, 1, "write-fail");
    assert.equal(writeFailRows[0].outcome, "ignored");

    // 8. Pre-tool block guard denies raw git branch -D on tracked branch; warn queues context.
    const denied = await h1.emit(
      "tool_call",
      {
        type: "tool_call",
        toolName: "bash",
        toolCallId: "pi-pre-1",
        input: { command: "git branch -D feat-pi-v2" },
      },
      ctx3,
    );
    assert.equal(denied.block, true);
    assert.match(denied.reason, /brot object clean obj_1/);

    writeFileSync(cfgFile, '[guard]\nmode = "warn"\n');
    const warned = await h1.emit(
      "tool_call",
      {
        type: "tool_call",
        toolName: "bash",
        toolCallId: "pi-pre-2",
        input: { command: "git branch -D feat-pi-v2" },
      },
      ctx3,
    );
    assert.equal(warned, undefined);
    const warnInjected = await h1.emit("context", { type: "context", messages: [] }, ctx3);
    assert.match(warnInjected.messages[0].content, /obj_1/);

    // 9. Post-compact injects tracked object context.
    await h1.emit("session_compact", { type: "session_compact", reason: "threshold" }, ctx3);
    const compactInjected = await h1.emit("context", { type: "context", messages: [] }, ctx3);
    assert.match(compactInjected.messages[0].content, /obj_1/);

    // 10. Reload shutdown keeps pi-s3 active; sessionless quit on Instance 2 ends ONLY pi-fork.
    await h1.emit("session_shutdown", { type: "session_shutdown", reason: "reload" }, ctx3);
    assert.equal(sessionRow("pi-s3").liveness, "active");

    await h2.emit(
      "session_shutdown",
      { type: "session_shutdown", reason: "quit" },
      fakeCtx({ sessionId: undefined, sessionFile: undefined, cwd: repo }),
    );
    assert.equal(sessionRow("pi-fork").liveness, "ended");
    assert.equal(sessionRow("pi-s3").liveness, "active");

    await h1.emit("session_shutdown", { type: "session_shutdown", reason: "quit" }, ctx3);
    assert.equal(sessionRow("pi-s3").liveness, "ended");

    // 11. Verify brot doctor reports zero errors and matching plugin_version.
    const doc = spawnSync(brotBin, ["doctor", "-o", "json"], {
      cwd: repo,
      env: process.env,
      encoding: "utf8",
    });
    assert.equal(doc.status, 0, doc.stderr);
    const piDoc = JSON.parse(doc.stdout).doctor.hooks.harnesses.find((h) => h.harness === "pi");
    assert.equal(piDoc.declaration, "declared");
    assert.equal(piDoc.errors, 0);
    assert.equal(piDoc.plugin_version, JSON.parse(readFileSync(PKG_PATH, "utf8")).version);
  } finally {
    for (const k of Object.keys(process.env)) {
      if (!(k in savedEnv)) delete process.env[k];
    }
    Object.assign(process.env, savedEnv);
    rmSync(tmp, { recursive: true, force: true });
  }
});
