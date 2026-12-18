// node --test tests/pi.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import piDefault, { createBrotExtension } from "../plugins/brot/pi/brot.ts";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const EXT_PATH = join(ROOT, "plugins/brot/pi/brot.ts");
const PKG_PATH = join(ROOT, "plugins/brot/package.json");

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

function fakeCtx({ sessionId = "s1", sessionFile = "/tmp/s1.jsonl", header = null, cwd = "/w/demo" } = {}) {
  return {
    cwd,
    sessionManager: {
      getSessionId: () => sessionId,
      getSessionFile: () => sessionFile,
      getHeader: () => header,
    },
  };
}

test("extension source uses literal spawn form recognized by brot doctor and valid package manifest", () => {
  const src = readFileSync(EXT_PATH, "utf8");
  assert.match(src, /spawn\(\s*"brot"\s*,\s*\[\s*"hook"\s*,\s*"pi"\s*,\s*event\s*\]/);
  const pkg = JSON.parse(readFileSync(PKG_PATH, "utf8"));
  assert.deepEqual(pkg.pi.extensions, ["./pi/brot.ts"]);
  assert.deepEqual(pkg.pi.skills, ["./skills"]);
});

test("session_start forwards startup, /new clearedFrom, /fork and CLI --fork forkedFrom, and injects context once", async () => {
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
    const ctx1 = fakeCtx({ sessionId: "s1", sessionFile: join(dir, "s1.jsonl") });
    await h.emit("session_start", { type: "session_start", reason: "startup" }, ctx1);
    assert.deepEqual(calls[0], {
      event: "session-start",
      wait: true,
      payload: {
        type: "session_start",
        sessionId: "s1",
        reason: "startup",
        cwd: "/w/demo",
        sessionFile: join(dir, "s1.jsonl"),
      },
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

    // Interactive /new reads clearedFrom from previousSessionFile line 1.
    const ctx2 = fakeCtx({ sessionId: "s2", sessionFile: join(dir, "s2.jsonl") });
    await h.emit(
      "session_start",
      { type: "session_start", reason: "new", previousSessionFile: parentFile },
      ctx2,
    );
    assert.equal(calls[1].payload.reason, "new");
    assert.equal(calls[1].payload.clearedFrom, "parent-uuid");
    assert.equal(calls[1].payload.forkedFrom, undefined);

    // Interactive /fork reads forkedFrom from header.parentSession.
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
    assert.equal(calls[2].payload.reason, "fork");
    assert.equal(calls[2].payload.forkedFrom, "parent-uuid");
    assert.equal(calls[2].payload.clearedFrom, undefined);

    // CLI `pi --fork <file>` emits reason: "startup" with header.parentSession.
    const ctx4 = fakeCtx({
      sessionId: "s4",
      sessionFile: join(dir, "s4.jsonl"),
      header: { type: "session", id: "s4", parentSession: parentFile },
    });
    await h.emit("session_start", { type: "session_start", reason: "startup" }, ctx4);
    assert.equal(calls[3].payload.reason, "startup");
    assert.equal(calls[3].payload.forkedFrom, "parent-uuid");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("tool_call runs pre-tool only for bash, blocks on deny, queues warn without clobbering, and fails open", async () => {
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

  // Deny blocks execution with reason.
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

test("tool_result trims write content and bounds bash output; session_compact strips compactionEntry", async () => {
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

  // Huge write content is stripped; only path + isError are sent.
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
  assert.deepEqual(calls[0].payload.input, { path: "/w/demo/big.txt" });
  assert.equal(calls[0].payload.isError, false);

  // Bash output is extracted and capped at 64 KiB chars.
  await h.emit(
    "tool_result",
    {
      type: "tool_result",
      toolName: "bash",
      toolCallId: "b1",
      input: { command: "gh pr create --fill" },
      isError: false,
      structuredContent: { output: "a".repeat(100_000), exit_code: 0 },
    },
    ctx,
  );
  assert.equal(calls[1].payload.exitCode, 0);
  assert.equal(calls[1].payload.output.length, 64 * 1024);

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
  assert.equal(calls[2].event, "post-compact");
  assert.equal(calls[2].payload.compactionEntry, undefined);
  assert.equal(calls[2].payload.reason, "threshold");
  assert.equal(calls[2].payload.willRetry, true);

  const injected = await h.emit("context", { type: "context", messages: [] }, ctx);
  assert.equal(injected.messages[0].content, "1 tracked object after compaction");

  // session_shutdown flushes and sends session-end.
  await h.emit("session_shutdown", { type: "session_shutdown", reason: "quit" }, ctx);
  assert.equal(calls[3].event, "session-end");
  assert.equal(calls[3].payload.reason, "quit");
});

test("default spawn path sets PLUGIN_ROOT, closes stdin, and fails open when brot is missing", async () => {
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
    assert.equal(rec.payload.sessionId, "spawn-1");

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
