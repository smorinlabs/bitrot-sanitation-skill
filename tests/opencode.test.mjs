// node --test tests/opencode.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const opencodeDir = resolve(dirname(fileURLToPath(import.meta.url)), "../plugins/brot/opencode");

const calls = [];
let failSpawn = false;
let preToolStdout = "";
let postCompactStdout = '{"context":"1 tracked object after compaction"}\n';
globalThis.Bun = {
  spawn(argv, opts) {
    if (failSpawn) throw new Error("ENOENT");
    let input = "";
    const rec = {
      argv,
      opts,
      get payload() {
        return JSON.parse(input);
      },
    };
    calls.push(rec);
    const ev = argv[3];
    const out =
      ev === "session-created" || ev === "session-forked"
        ? '{"context":"2 blockers cleared"}\n'
        : ev === "post-compact"
          ? postCompactStdout
          : ev === "pre-tool"
            ? preToolStdout
            : "";
    return {
      stdin: { write: (s) => (input += s), end() {} },
      stdout: new Blob([out]).stream(),
      exited: Promise.resolve(0),
    };
  },
};
const plugin = (await import("../plugins/brot/opencode/brot.js")).default;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function fakeCtx(events, { directory = "/w", sessionGet } = {}) {
  const hooks = {};
  return {
    hooks,
    location: { directory },
    event: {
      subscribe: () =>
        (async function* () {
          for (const e of events) yield e;
        })(),
    },
    tool: { hook: (n, f) => (hooks["tool." + n] = f) },
    session: {
      hook: (n, f) => (hooks["session." + n] = f),
      ...(sessionGet ? { get: sessionGet } : {}),
    },
  };
}

function pushableCtx({ directory = "/w", sessionGet } = {}) {
  const hooks = {};
  const queue = [];
  let waiter = null;
  let closed = false;
  return {
    hooks,
    location: { directory },
    pushEvent(ev) {
      if (waiter) {
        const w = waiter;
        waiter = null;
        w(ev);
      } else {
        queue.push(ev);
      }
    },
    close() {
      closed = true;
      if (waiter) {
        const w = waiter;
        waiter = null;
        w(null);
      }
    },
    event: {
      subscribe: () =>
        (async function* () {
          while (true) {
            if (queue.length) {
              yield queue.shift();
              continue;
            }
            if (closed) return;
            const next = await new Promise((r) => (waiter = r));
            if (next === null) return;
            yield next;
          }
        })(),
    },
    tool: { hook: (n, f) => (hooks["tool." + n] = f) },
    session: {
      hook: (n, f) => (hooks["session." + n] = f),
      ...(sessionGet ? { get: sessionGet } : {}),
    },
  };
}

const tick = () => new Promise((r) => setTimeout(r, 15));
const names = () => calls.map((c) => c.argv.join(" "));

async function freshPlugin(tag) {
  return (await import(`../plugins/brot/opencode/brot.js?v2=${tag}`)).default;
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

test("package.json declares valid ESM OpenCode plugin packaging", () => {
  const pkg = JSON.parse(readFileSync(resolve(opencodeDir, "package.json"), "utf8"));
  assert.equal(pkg.name, "brot-opencode");
  assert.equal(pkg.type, "module");
  assert.equal(pkg.exports["."], "./brot.js");
  assert.ok(typeof pkg.version === "string" && pkg.version.length > 0);
  assert.deepEqual(pkg.files, ["brot.js"]);
});

test("every call uses the literal argv brot doctor recognises, sets PLUGIN_ROOT, and emits v2 envelopes", async () => {
  calls.length = 0;
  const savedRoot = process.env.PLUGIN_ROOT;
  delete process.env.PLUGIN_ROOT;
  try {
    const ctx = fakeCtx([
      { type: "session.created", data: { sessionID: "child", parentID: "root", agent: "explore" } },
      { type: "session.execution.started", data: { sessionID: "root" } },
      { type: "session.execution.interrupted", data: { sessionID: "root", reason: "user" } },
      { type: "session.execution.interrupted", data: { sessionID: "root", reason: "shutdown" } },
      { type: "session.execution.failed", data: { sessionID: "root", reason: "shutdown" } },
      { type: "session.execution.succeeded", data: { sessionID: "root" } },
      { type: "session.deleted", data: { sessionID: "root" } },
      { type: "session.idle", data: { sessionID: "root" } },
    ]);
    await plugin.setup(ctx);
    await tick();
    assert.deepEqual(names(), [
      "brot hook opencode session-created",
      "brot hook opencode execution-ended",
      "brot hook opencode execution-ended",
      "brot hook opencode execution-ended",
      "brot hook opencode execution-ended",
      "brot hook opencode session-deleted",
    ]);

    const instanceId = calls[0].payload.instance_id;
    for (const c of calls) {
      assertV2Envelope(c.payload, c.argv[3]);
      assert.equal(c.payload.instance_id, instanceId);
      assert.equal(c.opts.env.PLUGIN_ROOT, opencodeDir);
    }

    assert.equal(calls[0].payload.session, "child");
    assert.equal(calls[0].payload.cwd, "/w");
    assert.deepEqual(calls[0].payload.evidence, {
      is_subagent: true,
      parent_session: "root",
      agent_type: "explore",
    });

    assert.equal(calls[1].payload.session, "root");
    assert.deepEqual(calls[1].payload.evidence, { reason: "user" });

    assert.equal(calls[2].payload.session, "root");
    assert.deepEqual(calls[2].payload.evidence, { reason: "shutdown", shutdown: true });

    assert.equal(calls[3].payload.session, "root");
    assert.deepEqual(calls[3].payload.evidence, { reason: "failed" });
    assert.deepEqual(calls[3].payload.harness_fields, {
      event_type: "session.execution.failed",
      raw_reason: "shutdown",
    });

    assert.equal(calls[4].payload.session, "root");
    assert.deepEqual(calls[4].payload.evidence, { reason: "succeeded" });

    assert.equal(calls[5].payload.session, "root");
    assert.deepEqual(calls[5].payload.evidence, { reason: "deleted" });
  } finally {
    if (savedRoot !== undefined) process.env.PLUGIN_ROOT = savedRoot;
  }
});

test("first tool of a root session synthesizes v2 session-created once, skips untracked tools, and injects context once", async () => {
  calls.length = 0;
  const ctx = fakeCtx([]);
  await plugin.setup(ctx);
  await ctx.hooks["tool.execute.after"]({
    sessionID: "r1",
    id: "call-1",
    tool: "shell",
    status: "completed",
    input: { command: "ls" },
    result: { output: { exitCode: 0, output: "a\n" } },
  });
  await ctx.hooks["tool.execute.after"]({
    sessionID: "r1",
    id: "call-2",
    tool: "read",
    status: "completed",
    input: { path: "a" },
  });
  await ctx.hooks["tool.execute.after"]({
    sessionID: "r1",
    callID: "call-3",
    tool: "write",
    status: "completed",
    input: { path: "a", content: "secret body that must be stripped" },
  });
  await tick();
  assert.deepEqual(names(), [
    "brot hook opencode session-created",
    "brot hook opencode tool-after",
    "brot hook opencode tool-after",
  ]);

  assertV2Envelope(calls[0].payload, "session-created");
  assert.equal(calls[0].payload.session, "r1");
  assert.equal(calls[0].payload.cwd, "/w");
  assert.deepEqual(calls[0].payload.evidence, { source: "startup", synthetic: true });
  assert.equal(calls[0].payload.clearedFrom, undefined);

  assertV2Envelope(calls[1].payload, "tool-after");
  assert.equal(calls[1].payload.session, "r1");
  assert.equal(calls[1].payload.call_id, "call-1");
  assert.equal(calls[1].payload.cwd, "/w");
  assert.deepEqual(calls[1].payload.evidence, {
    kind: "shell",
    command: "ls",
    exit_code: 0,
    failed: false,
    exit_known: true,
    output: "a\n",
  });

  assertV2Envelope(calls[2].payload, "tool-after");
  assert.equal(calls[2].payload.session, "r1");
  assert.equal(calls[2].payload.call_id, "call-3");
  assert.equal(calls[2].payload.cwd, "/w");
  assert.deepEqual(calls[2].payload.evidence, {
    kind: "file-write",
    path: "a",
    failed: false,
  });
  assert.ok(!JSON.stringify(calls[2].payload).includes("secret body"));

  const e = { sessionID: "r1", system: [] };
  ctx.hooks["session.context"](e);
  ctx.hooks["session.context"](e);
  assert.deepEqual(e.system, [{ type: "text", text: "2 blockers cleared" }]);
});

test("pre-tool only for shell; fork forwards v2 forked_from and cwd and remembers forked directory", async () => {
  calls.length = 0;
  const ctx = fakeCtx([], {
    sessionGet: async ({ sessionID }) => ({
      id: sessionID,
      fork: { sessionID: "parent-1", boundary: 2 },
      location: { directory: "/fork-dir" },
    }),
  });
  await plugin.setup(ctx);
  await ctx.hooks["tool.execute.before"]({ sessionID: "r1", tool: "read" });
  await ctx.hooks["tool.execute.before"]({ sessionID: "r1", tool: "shell" });
  await ctx.hooks["session.fork"]({ sessionID: "f1" });
  await tick();
  assert.deepEqual(names(), ["brot hook opencode pre-tool", "brot hook opencode session-forked"]);

  assertV2Envelope(calls[0].payload, "pre-tool");
  assert.equal(calls[0].payload.session, "r1");
  assert.equal(calls[0].payload.cwd, "/w");
  assert.deepEqual(calls[0].payload.evidence, { kind: "shell" });

  assertV2Envelope(calls[1].payload, "session-forked");
  assert.equal(calls[1].payload.session, "f1");
  assert.equal(calls[1].payload.cwd, "/fork-dir");
  assert.deepEqual(calls[1].payload.evidence, { source: "fork", forked_from: "parent-1" });

  // Later shell tool without input.workdir uses the forked session's remembered directory.
  await ctx.hooks["tool.execute.before"]({
    sessionID: "f1",
    tool: "shell",
    input: { command: "ls" },
  });
  assert.equal(calls[2].payload.cwd, "/fork-dir");
  assert.deepEqual(calls[2].payload.evidence, { kind: "shell", command: "ls" });

  const e = { sessionID: "f1", system: [] };
  ctx.hooks["session.context"](e);
  assert.deepEqual(e.system, [{ type: "text", text: "2 blockers cleared" }]);
});

test("fork fails open when ctx.session.get is absent or throws", async () => {
  const p = await freshPlugin("fork-fail-open");
  calls.length = 0;
  const ctx = fakeCtx([], {
    sessionGet: async () => {
      throw new Error("rpc failed");
    },
  });
  await p.setup(ctx);
  await ctx.hooks["session.fork"]({ sessionID: "f2" });
  await tick();
  assert.deepEqual(names(), ["brot hook opencode session-forked"]);
  assertV2Envelope(calls[0].payload, "session-forked");
  assert.equal(calls[0].payload.session, "f2");
  assert.equal(calls[0].payload.cwd, "/w");
  assert.deepEqual(calls[0].payload.evidence, { source: "fork" });
});

test("session.forked event is forwarded as v2 and deduplicated per instance with session.hook('fork')", async () => {
  const p = await freshPlugin("fork-event-dedup");
  calls.length = 0;
  const ctx = fakeCtx([
    {
      type: "session.forked",
      location: { directory: "/ev-dir" },
      data: { sessionID: "f3", parentID: "orig-3" },
    },
  ]);
  await p.setup(ctx);
  await tick();
  await ctx.hooks["session.fork"]({ sessionID: "f3" });
  await tick();
  assert.deepEqual(names(), ["brot hook opencode session-forked"]);
  assertV2Envelope(calls[0].payload, "session-forked");
  assert.equal(calls[0].payload.session, "f3");
  assert.equal(calls[0].payload.cwd, "/ev-dir");
  assert.deepEqual(calls[0].payload.evidence, { source: "fork", forked_from: "orig-3" });
});

test("per-session directory is tracked from session.created and cleaned up on session.deleted", async () => {
  const p = await freshPlugin("session-dirs-cleanup");
  calls.length = 0;
  const ctx = pushableCtx({ directory: "/default-dir" });
  const dispose = await p.setup(ctx);
  try {
    ctx.pushEvent({
      type: "session.created",
      data: { sessionID: "s-dir", location: { directory: "/proj-a" } },
    });
    await tick();
    await ctx.hooks["tool.execute.before"]({
      sessionID: "s-dir",
      tool: "shell",
      input: { command: "ls" },
    });
    assert.equal(calls.at(-1).payload.cwd, "/proj-a");

    // Delete cleans up instance-local pending context and remembered directory.
    ctx.pushEvent({ type: "session.deleted", data: { sessionID: "s-dir" } });
    await tick();
    const e = { sessionID: "s-dir", system: [] };
    ctx.hooks["session.context"](e);
    assert.deepEqual(e.system, []);
    await ctx.hooks["tool.execute.before"]({
      sessionID: "s-dir",
      tool: "shell",
      input: { command: "ls" },
    });
    assert.equal(calls.at(-1).payload.cwd, "/default-dir");
  } finally {
    ctx.close();
    await dispose();
  }
});

test("a missing brot never throws into OpenCode", async () => {
  failSpawn = true;
  try {
    const ctx = fakeCtx([{ type: "session.deleted", data: { sessionID: "x" } }]);
    const dispose = await plugin.setup(ctx);
    await ctx.hooks["tool.execute.after"]({ sessionID: "r9", tool: "shell" });
    await ctx.hooks["session.fork"]({ sessionID: "f9" });
    await tick();
    await dispose();
  } finally {
    failSpawn = false;
  }
});

test("v2 shim delegates /clear and multi-instance ownership to brot (distinct instance_id, zero client-side clearedFrom)", async () => {
  const p = await freshPlugin("v2-delegates-lineage");
  calls.length = 0;
  const ctxA = fakeCtx(
    [
      { type: "session.created", data: { sessionID: "A" } },
      { type: "session.created", data: { sessionID: "B" } },
    ],
    { directory: "/repo-a" },
  );
  const ctxB = fakeCtx(
    [{ type: "session.created", data: { sessionID: "A" } }],
    { directory: "/repo-a" },
  );
  const disposeA = await p.setup(ctxA);
  await tick();
  const disposeB = await p.setup(ctxB);
  await tick();

  const created = calls.filter((c) => c.argv[3] === "session-created").map((c) => c.payload);
  assert.equal(created.length, 3);
  for (const env of created) {
    assertV2Envelope(env, "session-created");
    assert.equal(env.clearedFrom, undefined);
    assert.equal(env.evidence.cleared_from, undefined);
    assert.deepEqual(env.evidence, { source: "startup", synthetic: false });
  }
  const instA = created[0].instance_id;
  const instB = created[2].instance_id;
  assert.equal(created[1].instance_id, instA);
  assert.notEqual(instA, instB, "each setup() must allocate its own UUID instance_id");

  await disposeA();
  await disposeB();
});

test("location.shutdown sends directory-scoped v2 InstanceShutdown and fails closed without absolute cwd", async () => {
  const p = await freshPlugin("v2-location-shutdown");
  calls.length = 0;

  const ctxAbs = fakeCtx([{ type: "location.shutdown", location: { directory: "/repo-a" } }], {
    directory: "/fallback",
  });
  const disposeAbs = await p.setup(ctxAbs);
  await tick();
  const shut = calls.filter((c) => c.argv[3] === "location-shutdown");
  assert.equal(shut.length, 1);
  assertV2Envelope(shut[0].payload, "location-shutdown");
  assert.equal(shut[0].payload.session, undefined);
  assert.equal(shut[0].payload.cwd, "/repo-a");
  assert.deepEqual(shut[0].payload.evidence, { scope: "directory", reason: "shutdown" });

  // Relative / missing directory must fail closed without emitting or widening to scope=instance.
  calls.length = 0;
  const ctxRel = fakeCtx([{ type: "location.shutdown", location: { directory: "relative/dir" } }], {
    directory: "also-relative",
  });
  const disposeRel = await p.setup(ctxRel);
  await tick();
  assert.equal(
    calls.filter((c) => c.argv[3] === "location-shutdown").length,
    0,
    "missing/relative cwd must fail closed and never widen directory shutdown",
  );

  // dispose() emits exactly one idempotent instance-scoped InstanceShutdown.
  calls.length = 0;
  await disposeAbs();
  await disposeAbs();
  const instShut = calls.filter((c) => c.argv[3] === "location-shutdown");
  assert.equal(instShut.length, 1, "dispose() must be idempotent");
  assertV2Envelope(instShut[0].payload, "location-shutdown");
  assert.equal(instShut[0].payload.session, undefined);
  assert.equal(instShut[0].payload.cwd, undefined);
  assert.deepEqual(instShut[0].payload.evidence, { scope: "instance", reason: "shutdown" });

  await disposeRel();
});

test("pre-tool guard deny throws Error with reason", async () => {
  const p = await freshPlugin("pre-tool-deny");
  calls.length = 0;
  preToolStdout =
    '{"decision":"deny","reason":"tracked object obj_1; run brot object clean obj_1"}\n';
  try {
    const ctx = fakeCtx([]);
    await p.setup(ctx);
    await assert.rejects(
      () =>
        ctx.hooks["tool.execute.before"]({
          sessionID: "r1",
          id: "pre-1",
          tool: "shell",
          input: { command: "rm -rf /w/scratch", workdir: "sub" },
        }),
      (err) =>
        err instanceof Error &&
        err.message === "tracked object obj_1; run brot object clean obj_1",
    );
    assert.deepEqual(names(), ["brot hook opencode pre-tool"]);
    assertV2Envelope(calls[0].payload, "pre-tool");
    assert.equal(calls[0].payload.cwd, "/w");
    assert.equal(calls[0].payload.call_id, "pre-1");
    assert.deepEqual(calls[0].payload.evidence, {
      kind: "shell",
      command: "rm -rf /w/scratch",
      cwd: "sub",
    });
  } finally {
    preToolStdout = "";
  }
});

test("pre-tool guard warn queues context without throwing or clobbering prior context", async () => {
  const p = await freshPlugin("pre-tool-warn");
  calls.length = 0;
  preToolStdout =
    '{"decision":"warn","reason":"guard reason","context":"warn: tracked object obj_2"}\n';
  try {
    const ctx = fakeCtx([{ type: "session.created", data: { sessionID: "w1" } }]);
    await p.setup(ctx);
    await tick();
    await ctx.hooks["tool.execute.before"]({
      sessionID: "w1",
      tool: "shell",
      input: { command: "rm /w/a" },
    });
    const e = { sessionID: "w1", system: [] };
    ctx.hooks["session.context"](e);
    assert.deepEqual(e.system, [{ type: "text", text: "2 blockers cleared\nwarn: tracked object obj_2" }]);

    // Fallback to reason when context is omitted.
    preToolStdout = '{"decision":"warn","reason":"only reason present"}\n';
    await ctx.hooks["tool.execute.before"]({
      sessionID: "w1",
      tool: "shell",
      input: { command: "rm /w/b" },
    });
    const e2 = { sessionID: "w1", system: [] };
    ctx.hooks["session.context"](e2);
    assert.deepEqual(e2.system, [{ type: "text", text: "only reason present" }]);
  } finally {
    preToolStdout = "";
  }
});

test("pre-tool guard fails open on empty, malformed, unknown, or spawn-error output", async () => {
  const p = await freshPlugin("pre-tool-fail-open");
  const ctx = fakeCtx([]);
  await p.setup(ctx);
  for (const out of ["", "not json\n", "[]\n", '{"decision":"allow"}\n']) {
    preToolStdout = out;
    await ctx.hooks["tool.execute.before"]({
      sessionID: "fo1",
      tool: "shell",
      input: { command: "rm /w/x" },
    });
  }
  preToolStdout = "";
  failSpawn = true;
  try {
    await ctx.hooks["tool.execute.before"]({
      sessionID: "fo1",
      tool: "shell",
      input: { command: "rm /w/x" },
    });
  } finally {
    failSpawn = false;
  }
  const e = { sessionID: "fo1", system: [] };
  ctx.hooks["session.context"](e);
  assert.deepEqual(e.system, []);
});

test("session.compaction.ended forwards v2 post-compact stripping data.text and injects context", async () => {
  const p = await freshPlugin("post-compact");
  calls.length = 0;
  const ctx = fakeCtx([
    {
      type: "session.compaction.ended",
      data: { sessionID: "c1", reason: "manual", text: "huge private summary" },
    },
  ]);
  await p.setup(ctx);
  await tick();
  assert.deepEqual(names(), ["brot hook opencode post-compact"]);
  assertV2Envelope(calls[0].payload, "post-compact");
  assert.equal(calls[0].payload.session, "c1");
  assert.equal(calls[0].payload.cwd, "/w");
  assert.deepEqual(calls[0].payload.evidence, {});
  assert.deepEqual(calls[0].payload.harness_fields, {
    event_type: "session.compaction.ended",
    reason: "manual",
  });
  assert.ok(!JSON.stringify(calls[0].payload).includes("huge private summary"));

  const e = { sessionID: "c1", system: [] };
  ctx.hooks["session.context"](e);
  assert.deepEqual(e.system, [{ type: "text", text: "1 tracked object after compaction" }]);
});

test("shell tool-after captures exit_code/failed/exit_known, relative workdir, and caps huge output without splitting surrogates", async () => {
  const p = await freshPlugin("shell-v2-fields");
  calls.length = 0;
  const ctx = fakeCtx([{ type: "session.created", data: { sessionID: "s-sh" } }], {
    directory: "/repo",
  });
  await p.setup(ctx);
  await tick();
  calls.length = 0;

  // 1. Completed shell with missing exit code fails closed (failed=true, exit_known=false).
  await ctx.hooks["tool.execute.after"]({
    sessionID: "s-sh",
    id: "c-no-exit",
    tool: "shell",
    status: "completed",
    input: { command: "git branch x", workdir: "rel/sub" },
    result: { content: [{ type: "text", text: "fallback text" }] },
  });
  assert.equal(calls[0].payload.cwd, "/repo");
  assert.equal(calls[0].payload.call_id, "c-no-exit");
  assert.deepEqual(calls[0].payload.evidence, {
    kind: "shell",
    command: "git branch x",
    cwd: "rel/sub",
    failed: true,
    exit_known: false,
    output: "fallback text",
  });

  // 2. Non-completed status fails closed even if exitCode=0 (exit_known=true).
  await ctx.hooks["tool.execute.after"]({
    sessionID: "s-sh",
    tool: "shell",
    status: "error",
    input: { command: "git branch y" },
    result: { output: { exitCode: 0 } },
  });
  assert.equal(calls[1].payload.evidence.failed, true);
  assert.equal(calls[1].payload.evidence.exit_known, true);

  // 3. Huge shell output is capped head+tail preserving trailing PR URL and never splitting UTF-16 surrogates.
  const head = "HEAD_MARKER " + "😀".repeat(25_000);
  const tail = "😀".repeat(25_000) + " https://github.com/acme/repo/pull/99\n";
  await ctx.hooks["tool.execute.after"]({
    sessionID: "s-sh",
    id: "c-big",
    tool: "shell",
    status: "completed",
    input: { command: "gh pr create --fill" },
    result: { output: { exitCode: 0, output: head + tail } },
  });
  const out = calls[2].payload.evidence.output;
  assert.ok(out.length <= 65_536, `expected capped output <= 65536 chars, got ${out.length}`);
  assert.ok(out.startsWith("HEAD_MARKER "), "head should be preserved");
  assert.ok(out.endsWith("https://github.com/acme/repo/pull/99\n"), "tail PR URL should be preserved");
  assert.equal(Buffer.from(out, "utf8").toString("utf8"), out, "no split surrogate pairs");
  assert.ok(!out.includes("\uFFFD"), "no replacement characters");

  // 4. Multi-line output snaps head/tail cuts to newline boundaries so a URL straddling
  //    the cut is never truncated mid-number (e.g., /pull/1234 -> /pull/12).
  const preLines = "line\n".repeat(6548); // 32,740 chars
  const straddlingUrl = "https://github.com/acme/repo/pull/123456\n";
  const midNoise = "noise\n".repeat(7000);
  const tailPr = "https://github.com/acme/repo/pull/999\n";
  await ctx.hooks["tool.execute.after"]({
    sessionID: "s-sh",
    id: "c-lines",
    tool: "shell",
    status: "completed",
    input: { command: "gh pr create --fill" },
    result: { output: { exitCode: 0, output: preLines + straddlingUrl + midNoise + tailPr } },
  });
  const mlOut = calls[3].payload.evidence.output;
  assert.ok(mlOut.length <= 65_536);
  assert.ok(!mlOut.includes("/pull/123"), "must not cut straddling PR URL mid-number");
  assert.ok(mlOut.endsWith(tailPr), "complete trailing PR URL must be preserved");
});

test("write pre-stat sets evidence.existed_before, strips input.content, follows abs dir precedence, and caps UTF-8 pending context", async () => {
  const fsMod = await import("node:fs");
  const osMod = await import("node:os");
  const pathMod = await import("node:path");
  const p = await freshPlugin("write-prestat-utf8");
  const tmp = fsMod.mkdtempSync(pathMod.join(osMod.tmpdir(), "brot-oc-m3-"));
  const dirA = pathMod.join(tmp, "a");
  const dirB = pathMod.join(tmp, "b");
  fsMod.mkdirSync(dirA);
  fsMod.mkdirSync(dirB);
  const existingInB = pathMod.join(dirB, "existing.txt");
  const freshInB = pathMod.join(dirB, "fresh.txt");
  fsMod.writeFileSync(existingInB, "old\n");

  const savedPostCompact = postCompactStdout;
  try {
    calls.length = 0;
    // 1 ASCII byte before 4-byte emojis so 8192 cuts mid-character (1 + 2047*4 = 8189).
    const bigEmoji = "a" + "😀".repeat(3000);
    postCompactStdout = JSON.stringify({ context: bigEmoji }) + "\n";

    const circular = { type: "session.execution.succeeded", data: { sessionID: "c-bad" } };
    circular.self = circular;
    const ctx = fakeCtx(
      [
        circular,
        { type: "session.compaction.ended", data: { sessionID: "utf8-ses" } },
        { type: "session.compaction.ended", data: { sessionID: "evict-ses" } },
        { type: "session.deleted", data: { sessionID: "evict-ses" } },
      ],
      { directory: dirA },
    );
    const dispose = await p.setup(ctx);
    await tick();

    // Stream survived circular event and truncated mid-emoji cleanly on UTF-8 boundary.
    const ctxEvent = { sessionID: "utf8-ses", system: [] };
    ctx.hooks["session.context"](ctxEvent);
    assert.equal(ctxEvent.system.length, 1);
    const injected = ctxEvent.system[0].text;
    const byteLen = Buffer.byteLength(injected, "utf8");
    assert.equal(byteLen, 8189, `expected exact mid-char trim to 8189 bytes, got ${byteLen}`);
    assert.ok(!injected.includes("\uFFFD"), "UTF-8 truncation must not produce replacement chars");

    // session.deleted evicted pending context.
    const evictedCtx = { sessionID: "evict-ses", system: [] };
    ctx.hooks["session.context"](evictedCtx);
    assert.equal(evictedCtx.system.length, 0, "session.deleted must evict pending context");

    // pendingContext caps at 4 entries across compaction loops.
    postCompactStdout = '{"context":"compaction line"}\n';
    const ctxLoop = fakeCtx(
      Array.from({ length: 8 }, () => ({ type: "session.compaction.ended", data: { sessionID: "loop-s" } })),
      { directory: dirA },
    );
    const disposeLoop = await p.setup(ctxLoop);
    await tick();
    const eLoop = { sessionID: "loop-s", system: [] };
    ctxLoop.hooks["session.context"](eLoop);
    assert.equal(eLoop.system[0].text.split("\n").length, 4);
    await disposeLoop();

    // Relative e.location.directory is skipped in favor of absolute e.directory (dirB).
    calls.length = 0;
    const hugeBody = "Z".repeat(200_000);
    const existingEv = {
      sessionID: "dir-ses",
      callID: "call-1",
      tool: "write",
      status: "completed",
      location: { directory: "relative/not-absolute" },
      directory: dirB,
      input: { path: "existing.txt", content: hugeBody },
    };
    const freshEv = {
      sessionID: "dir-ses",
      callID: "call-2",
      tool: "write",
      status: "completed",
      directory: dirB,
      input: { path: freshInB, content: hugeBody },
    };
    const beforeCalls = calls.length;
    await ctx.hooks["tool.execute.before"](existingEv);
    await ctx.hooks["tool.execute.before"](freshEv);
    assert.equal(calls.length, beforeCalls, "write pre-stat must not spawn brot");

    fsMod.writeFileSync(freshInB, "new\n");
    await ctx.hooks["tool.execute.after"](existingEv);
    await ctx.hooks["tool.execute.after"](freshEv);
    const toolAfters = calls.filter((c) => c.argv[3] === "tool-after");
    assert.equal(toolAfters.length, 2);
    assert.equal(toolAfters[0].payload.cwd, dirB);
    assert.deepEqual(toolAfters[0].payload.evidence, {
      kind: "file-write",
      path: "existing.txt",
      existed_before: true,
      failed: false,
    });
    assert.deepEqual(toolAfters[1].payload.evidence, {
      kind: "file-write",
      path: freshInB,
      existed_before: false,
      failed: false,
    });
    assert.ok(!JSON.stringify(toolAfters[0].payload).includes("ZZZZZZ"), "file body must be stripped");

    await dispose();
  } finally {
    postCompactStdout = savedPostCompact;
    fsMod.rmSync(tmp, { recursive: true, force: true });
  }
});

test("dispose drops late in-flight context, pending forks, and buffered stream events", async () => {
  const p = await freshPlugin("dispose-late-drop");
  const savedSpawn = globalThis.Bun.spawn;
  try {
    // 1. Late async post-compact resolving AFTER dispose() must not re-queue pendingContext.
    let releaseSlow;
    const slowGate = new Promise((r) => (releaseSlow = r));
    globalThis.Bun.spawn = (argv, opts) => {
      if (argv[3] === "post-compact") {
        return {
          stdin: { write() {}, end() {} },
          stdout: new ReadableStream({
            async start(controller) {
              await slowGate;
              controller.enqueue(new TextEncoder().encode('{"context":"late ghost context"}\n'));
              controller.close();
            },
          }),
          exited: slowGate.then(() => 0),
        };
      }
      return savedSpawn(argv, opts);
    };
    const ctxC = fakeCtx([{ type: "session.compaction.ended", data: { sessionID: "late-ses" } }]);
    const disposeC = await p.setup(ctxC);
    await tick();
    await disposeC();
    releaseSlow();
    await tick();
    const lateCtx = { sessionID: "late-ses", system: [] };
    ctxC.hooks["session.context"](lateCtx);
    assert.equal(lateCtx.system.length, 0);

    // 2. Disposing mid-resolveForkInfo suppresses late session-forked emission.
    globalThis.Bun.spawn = savedSpawn;
    let releaseFork;
    const forkGate = new Promise((r) => (releaseFork = r));
    const ctxD = fakeCtx([], {
      sessionGet: async () => {
        await forkGate;
        return { parentID: "orig-parent", directory: "/w" };
      },
    });
    const disposeD = await p.setup(ctxD);
    calls.length = 0;
    const forkPromise = ctxD.hooks["session.fork"]({ sessionID: "fork-mid" });
    await disposeD();
    releaseFork();
    await forkPromise;
    assert.equal(
      calls.filter((c) => c.argv[3] === "session-forked").length,
      0,
      "disposed instance must not emit session-forked after late resolveForkInfo",
    );

    // 3. Post-disposal buffered stream event is ignored cleanly.
    let releaseBufferedEv;
    const bufferedEvGate = new Promise((r) => (releaseBufferedEv = r));
    const ctxJ = {
      hooks: {},
      location: { directory: "/w" },
      event: {
        subscribe: () =>
          (async function* () {
            await bufferedEvGate;
            yield { type: "session.created", data: { sessionID: "post-dispose-root" } };
          })(),
      },
      tool: { hook: (n, f) => (ctxJ.hooks["tool." + n] = f) },
      session: { hook: (n, f) => (ctxJ.hooks["session." + n] = f) },
    };
    const disposeJ = await p.setup(ctxJ);
    calls.length = 0;
    await disposeJ();
    releaseBufferedEv();
    await tick();
    assert.equal(
      calls.filter((c) => c.argv[3] === "session-created").length,
      0,
      "disposed instance must ignore late buffered session.created events",
    );
  } finally {
    globalThis.Bun.spawn = savedSpawn;
  }
});

test("first untracked tool still synthesizes root session-created; stalled brot fails open after timeout with kill", async () => {
  const p = await freshPlugin("untracked-first-and-timeout");
  calls.length = 0;
  const ctx = fakeCtx([]);
  const dispose = await p.setup(ctx);
  await ctx.hooks["tool.execute.after"]({
    sessionID: "r-read-first",
    tool: "read",
    status: "completed",
    input: { path: "README.md" },
  });
  assert.deepEqual(names(), ["brot hook opencode session-created"]);
  assert.equal(calls[0].payload.session, "r-read-first");
  assert.equal(calls[0].payload.evidence.synthetic, true);
  await dispose();

  const savedSpawn = globalThis.Bun.spawn;
  // Keep Node 22's event loop alive while awaiting the mocked unref()'d deadline timer.
  const keepAlive = setTimeout(() => {}, 10_000);
  const killSignals = [];
  let finishChild;
  const childExited = new Promise((r) => (finishChild = r));
  let disposeTimeout;
  try {
    globalThis.Bun.spawn = () => ({
      stdin: { write() {}, end() {} },
      stdout: new ReadableStream({ start() {} }),
      exited: childExited,
      kill(sig) {
        killSignals.push(sig);
        if (sig === "SIGKILL") finishChild(137);
      },
    });
    const ctxTimeout = fakeCtx([]);
    disposeTimeout = await p.setup(ctxTimeout);
    const t0 = Date.now();
    await ctxTimeout.hooks["tool.execute.before"]({
      sessionID: "r-hang",
      tool: "shell",
      input: { command: "rm /w/file" },
    });
    const elapsed = Date.now() - t0;
    assert.ok(elapsed >= 1800 && elapsed < 4000, `expected ~2s timeout fail-open, got ${elapsed}ms`);
    assert.ok(killSignals.includes("SIGTERM"), `expected SIGTERM on stalled brot, got ${JSON.stringify(killSignals)}`);
    await new Promise((r) => setTimeout(r, 350));
    assert.ok(killSignals.includes("SIGKILL"), `expected SIGKILL escalation, got ${JSON.stringify(killSignals)}`);
  } finally {
    clearTimeout(keepAlive);
    finishChild(0);
    globalThis.Bun.spawn = savedSpawn;
    if (disposeTimeout) await disposeTimeout();
  }
});

test("live real-brot v2 SQLite E2E: doctor, same-instance-clear, multi-instance isolation, shutdown, and delivery_key", async (t) => {
  const fs = await import("node:fs");
  const os = await import("node:os");
  const path = await import("node:path");
  const { spawnSync } = await import("node:child_process");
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

  const savedBun = globalThis.Bun;
  delete globalThis.Bun;
  const savedEnv = { ...process.env };
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "brot-oc-v2-e2e-"));
  const root = fs.realpathSync(tmp);
  try {
    if (path.isAbsolute(brotBin)) {
      process.env.PATH = `${path.dirname(brotBin)}:${process.env.PATH || ""}`;
    }
    const home = path.join(root, "home");
    const cfgHome = path.join(home, ".config");
    const stateHome = path.join(home, ".local", "state");
    const dataHome = path.join(home, ".local", "share");
    const ocCfgDir = path.join(cfgHome, "opencode");
    const ocPluginsDir = path.join(ocCfgDir, "plugins");
    const repoA = path.join(home, "repo-a");
    const repoB = path.join(home, "repo-b");
    const outside = path.join(home, "outside");
    const dbPath = path.join(dataHome, "brot", "brot.db");
    for (const d of [home, cfgHome, stateHome, dataHome, ocPluginsDir, repoA, repoB, outside]) {
      fs.mkdirSync(d, { recursive: true });
    }
    // Symlink our OpenCode plugin package into throwaway OPENCODE_CONFIG_DIR so `brot doctor` audits it.
    fs.symlinkSync(opencodeDir, path.join(ocPluginsDir, "brot"));

    for (const k of [
      "BROT_SESSION",
      "BROT_CONFIG",
      "XDG_CONFIG_DIRS",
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
    process.env.OPENCODE_CONFIG_DIR = ocCfgDir;
    process.env.BROT_DB = dbPath;

    const init = spawnSync(brotBin, ["doctor", "--fix", "-o", "json"], {
      cwd: repoA,
      env: process.env,
      encoding: "utf8",
    });
    assert.equal(init.status, 0, `brot doctor --fix failed: ${init.stderr}`);
    const docReport = JSON.parse(init.stdout);
    const ocHook = (docReport.doctor?.hooks?.harnesses || []).find((h) => h.harness === "opencode");
    assert.ok(ocHook, `expected opencode entry in doctor report: ${init.stdout}`);
    assert.equal(ocHook.declaration, "declared", `brot doctor must recognize v2 brot.js: ${JSON.stringify(ocHook)}`);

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
            "SELECT instance_id, liveness, start_source, end_reason, start_cwd FROM sessions WHERE harness='opencode' AND harness_session_id=?",
          )
          .get(sid),
      );

    const p = await freshPlugin(`real-e2e-${Date.now()}`);
    const ctx1 = pushableCtx({ directory: repoA });
    const ctx2 = pushableCtx({ directory: repoA });
    const dispose1 = await p.setup(ctx1);
    const dispose2 = await p.setup(ctx2);

    try {
      // 1. Chained /clear in Instance 1 / repoA: A -> B -> C (SQLite `same-instance-clear`, zero client-side clearedFrom).
      for (const sid of ["oc-clear-A", "oc-clear-B", "oc-clear-C"]) {
        const before = maxEventId();
        ctx1.pushEvent({ type: "session.created", data: { sessionID: sid, location: { directory: repoA } } });
        const rows = await waitEvents(before, 1, sid);
        assert.equal(rows[0].outcome, "ok");
      }
      assert.equal(sessionRow("oc-clear-A").liveness, "ended");
      assert.equal(sessionRow("oc-clear-A").end_reason, "clear");
      assert.equal(sessionRow("oc-clear-B").liveness, "ended");
      assert.equal(sessionRow("oc-clear-B").end_reason, "clear");
      assert.equal(sessionRow("oc-clear-C").liveness, "active");
      assert.equal(sessionRow("oc-clear-C").start_source, "clear");
      const inst1Id = sessionRow("oc-clear-C").instance_id;
      assert.match(inst1Id, UUID_RE);

      // 2. Cross-repo root in Instance 1 / repoB stays active and does NOT clear oc-clear-C.
      {
        const before = maxEventId();
        ctx1.pushEvent({ type: "session.created", data: { sessionID: "oc-repoB", location: { directory: repoB } } });
        await waitEvents(before, 1, "oc-repoB");
        assert.equal(sessionRow("oc-clear-C").liveness, "active");
        assert.equal(sessionRow("oc-repoB").liveness, "active");
        assert.equal(sessionRow("oc-repoB").instance_id, inst1Id);
      }

      // 3. Multi-instance isolation: Instance 2 replaying session.created for Instance 1's active oc-clear-C
      //    is ignored (DuplicateInstanceStart) and broadcast events do NOT steal instance_id.
      {
        const before = maxEventId();
        ctx2.pushEvent({ type: "session.created", data: { sessionID: "oc-clear-C", location: { directory: repoA } } });
        const rows = await waitEvents(before, 1, "dup-inst2");
        assert.equal(rows[0].outcome, "ignored");
        assert.equal(sessionRow("oc-clear-C").instance_id, inst1Id);
      }
      {
        const before = maxEventId();
        ctx2.pushEvent({ type: "session.execution.succeeded", data: { sessionID: "oc-clear-C" } });
        ctx2.pushEvent({ type: "session.compaction.ended", data: { sessionID: "oc-clear-C" } });
        await waitEvents(before, 2, "broadcast-inst2");
        assert.equal(sessionRow("oc-clear-C").instance_id, inst1Id);
      }

      // 4. Two live roots in Instance 2 / repoA (X via session.created, Y via synthetic tool.execute.after):
      //    a third root Z stays ambiguous and links nothing.
      {
        const before = maxEventId();
        ctx2.pushEvent({ type: "session.created", data: { sessionID: "oc-2-X", location: { directory: repoA } } });
        await waitEvents(before, 1, "oc-2-X");
        const beforeTool = maxEventId();
        await ctx2.hooks["tool.execute.after"]({
          sessionID: "oc-2-Y",
          id: "call-y-1",
          tool: "shell",
          status: "completed",
          input: { command: "echo hi" },
          result: { output: { exitCode: 0, output: "hi\n" } },
        });
        await waitEvents(beforeTool, 2, "oc-2-Y synthetic+tool");
        const beforeZ = maxEventId();
        ctx2.pushEvent({ type: "session.created", data: { sessionID: "oc-2-Z", location: { directory: repoA } } });
        await waitEvents(beforeZ, 1, "oc-2-Z");
        assert.equal(sessionRow("oc-2-X").liveness, "active");
        assert.equal(sessionRow("oc-2-Y").liveness, "active");
        assert.equal(sessionRow("oc-2-Z").liveness, "active");
      }

      // 5. v2 delivery_key exact-once deduplication + H1 zero raw paths.
      {
        const scratchFile = path.join(outside, "v2-dedup.txt");
        await ctx1.hooks["tool.execute.before"]({
          sessionID: "oc-clear-C",
          id: "call-dedup-1",
          tool: "write",
          input: { path: scratchFile },
        });
        fs.writeFileSync(scratchFile, "secret-payload\n");
        const writeEv = {
          sessionID: "oc-clear-C",
          id: "call-dedup-1",
          tool: "write",
          status: "completed",
          input: { path: scratchFile, content: "secret-payload\n" },
          existedBefore: false,
        };
        const before1 = maxEventId();
        await ctx1.hooks["tool.execute.after"](writeEv);
        const r1 = await waitEvents(before1, 1, "write-1");
        assert.equal(r1[0].outcome, "ok");

        const before2 = maxEventId();
        await ctx1.hooks["tool.execute.after"](writeEv);
        const r2 = await waitEvents(before2, 1, "write-retry");
        assert.equal(r2[0].outcome, "ignored");

        const objCount = queryDb((db) => Number(db.prepare("SELECT COUNT(*) AS c FROM objects").get().c));
        assert.equal(objCount, 1);
        const dkeys = queryDb((db) =>
          db.prepare("SELECT delivery_key FROM hook_events WHERE delivery_key IS NOT NULL").all(),
        );
        assert.ok(dkeys.length >= 1);
        for (const row of dkeys) {
          assert.ok(!row.delivery_key.includes("v2-dedup.txt"), `H1 leak: ${row.delivery_key}`);
          assert.ok(!row.delivery_key.includes(outside), `H1 leak: ${row.delivery_key}`);
        }
      }

      // 6. Verify continues links: ONLY oc-clear-B -> oc-clear-A and oc-clear-C -> oc-clear-B.
      const continues = queryDb((db) =>
        db
          .prepare(
            "SELECT s1.harness_session_id AS src, s2.harness_session_id AS dst, l.link_source, l.rule " +
              "FROM session_links l JOIN sessions s1 ON s1.id=l.src JOIN sessions s2 ON s2.id=l.dst " +
              "WHERE l.kind='continues' ORDER BY l.src",
          )
          .all(),
      );
      assert.deepEqual(
        continues.map((r) => [r.src, r.dst, r.link_source, r.rule]),
        [
          ["oc-clear-B", "oc-clear-A", "inferred", "same-instance-clear"],
          ["oc-clear-C", "oc-clear-B", "inferred", "same-instance-clear"],
        ],
      );

      // 7. Disposing Instance 2 ends ONLY Instance 2's sessions (leaves Instance 1's oc-clear-C and oc-repoB active).
      {
        const before = maxEventId();
        await dispose2();
        const rows = await waitEvents(before, 1, "dispose2");
        assert.equal(rows[0].event, "location-shutdown");
        assert.equal(rows[0].outcome, "ok");
        assert.equal(sessionRow("oc-2-X").liveness, "ended");
        assert.equal(sessionRow("oc-2-Y").liveness, "ended");
        assert.equal(sessionRow("oc-2-Z").liveness, "ended");
        assert.equal(sessionRow("oc-clear-C").liveness, "active");
        assert.equal(sessionRow("oc-repoB").liveness, "active");
      }

      // 8. Directory-scoped location.shutdown on Instance 1 for repoA ends ONLY oc-clear-C, leaving oc-repoB active.
      {
        const before = maxEventId();
        ctx1.pushEvent({ type: "location.shutdown", location: { directory: repoA } });
        const rows = await waitEvents(before, 1, "loc-shutdown-repoA");
        assert.equal(rows[0].event, "location-shutdown");
        assert.equal(rows[0].outcome, "ok");
        assert.equal(sessionRow("oc-clear-C").liveness, "ended");
        assert.equal(sessionRow("oc-repoB").liveness, "active");
      }

      // 9. Disposing Instance 1 ends cross-directory oc-repoB via instance-scoped InstanceShutdown.
      {
        const before = maxEventId();
        await dispose1();
        const rows = await waitEvents(before, 1, "dispose1");
        assert.equal(rows[0].event, "location-shutdown");
        assert.equal(rows[0].outcome, "ok");
        assert.equal(sessionRow("oc-repoB").liveness, "ended");
      }

      // 10. Deleted root pushed back-to-back with a new root is awaited in order
      //     and never taken as a /clear predecessor.
      {
        const ctx3 = pushableCtx({ directory: repoA });
        const dispose3 = await p.setup(ctx3);
        try {
          const b1 = maxEventId();
          ctx3.pushEvent({ type: "session.created", data: { sessionID: "oc-del-1", location: { directory: repoA } } });
          await waitEvents(b1, 1, "oc-del-1");
          const b2 = maxEventId();
          // Back-to-back without awaiting between pushes: brot.js awaits session-deleted before session-created.
          ctx3.pushEvent({ type: "session.deleted", data: { sessionID: "oc-del-1" } });
          ctx3.pushEvent({ type: "session.created", data: { sessionID: "oc-del-2", location: { directory: repoA } } });
          await waitEvents(b2, 2, "oc-del-1 delete + oc-del-2 create");
          assert.equal(sessionRow("oc-del-1").liveness, "ended");
          assert.equal(sessionRow("oc-del-1").end_reason, "deleted");
          assert.equal(sessionRow("oc-del-2").start_source, "startup");
        } finally {
          ctx3.close();
          await dispose3();
        }
      }
    } finally {
      ctx1.close();
      ctx2.close();
      await dispose1();
      await dispose2();
    }
  } finally {
    globalThis.Bun = savedBun;
    for (const k of Object.keys(process.env)) {
      if (!(k in savedEnv)) delete process.env[k];
    }
    Object.assign(process.env, savedEnv);
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("eval corpus replay (all Schema v2 scenarios) through real brot.js + real brot binary", async (t) => {
  const corpusRoot = process.env.BROT_EVAL_CORPUS;
  if (!corpusRoot) {
    t.skip("BROT_EVAL_CORPUS is not set");
    return;
  }
  const fs = await import("node:fs");
  const os = await import("node:os");
  const path = await import("node:path");
  const { execFileSync, spawnSync } = await import("node:child_process");
  const { DatabaseSync } = await import("node:sqlite");

  const files = ["regression", "holdout"]
    .map((s) => path.join(corpusRoot, s))
    .filter((d) => fs.existsSync(d))
    .flatMap((d) =>
      fs.readdirSync(d)
        .filter((f) => f.endsWith(".json"))
        .sort()
        .map((f) => path.join(d, f)),
    );
  assert.ok(files.length >= 23, `expected >= 23 corpus scenarios under ${corpusRoot}, got ${files.length}`);

  const brotBin = process.env.BROT_BIN || "brot";
  const savedBun = globalThis.Bun;
  delete globalThis.Bun;
  const savedEnv = { ...process.env };

  const GIT_SELECTING = [
    "GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_COMMON_DIR", "GIT_OBJECT_DIRECTORY", "GIT_NAMESPACE",
  ];
  const SESSION_VARS = [
    "BROT_SESSION", "CLAUDE_CODE_SESSION_ID", "CODEX_THREAD_ID",
    "MUSE_SESSION_ID", "OPENCODE_SESSION_ID", "ANTIGRAVITY_CONVERSATION_ID",
  ];

  const gitEnv = () => {
    const e = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", GIT_TERMINAL_PROMPT: "0", LC_ALL: "C" };
    for (const k of GIT_SELECTING) delete e[k];
    return e;
  };
  const mustGit = (cwd, args) => {
    execFileSync(
      "git",
      ["-c", "user.name=brot-test", "-c", "user.email=brot@example.invalid", "-c", "init.defaultBranch=main", "-c", "protocol.file.allow=always", "-C", cwd, ...args],
      { env: gitEnv(), stdio: "pipe" },
    );
  };
  const expand = (s, vars) => {
    let out = s;
    for (const [k, v] of Object.entries(vars)) out = out.replaceAll(k, v);
    return out;
  };
  const resolveContained = (root, tmpl, vars) => {
    const raw = path.resolve(expand(tmpl, vars));
    const rel = path.relative(root, raw);
    assert.ok(!rel.startsWith("..") && !path.isAbsolute(rel), `SECURITY: path ${raw} escapes ${root}`);
    return raw;
  };
  const applyFixtureOps = (root, ops, vars) => {
    for (const op of ops) {
      const kind = op.op;
      if (kind === "create-worktree") {
        const repo = resolveContained(root, op.repo, vars);
        const p = resolveContained(root, op.path, vars);
        fs.mkdirSync(path.dirname(p), { recursive: true });
        const start = op.start_point || "HEAD";
        if (op.detach) mustGit(repo, ["worktree", "add", "--detach", p, start]);
        else if (op.branch) mustGit(repo, ["worktree", "add", "-b", op.branch, p, start]);
        else mustGit(repo, ["worktree", "add", p, start]);
        if (op.commit) {
          fs.writeFileSync(path.join(p, "unpushed.txt"), "local work\n");
          mustGit(p, ["add", "unpushed.txt"]);
          mustGit(p, ["commit", "-q", "-m", "local unpushed change"]);
        }
      } else if (kind === "create-branch") {
        mustGit(resolveContained(root, op.repo, vars), ["branch", op.name]);
      } else if (kind === "delete-branch") {
        mustGit(resolveContained(root, op.repo, vars), ["branch", "-D", op.name]);
      } else if (kind === "push-remote-branch") {
        mustGit(resolveContained(root, op.repo, vars), ["push", "-q", "-u", op.remote || "origin", op.branch]);
      } else if (kind === "set-remote-url") {
        mustGit(resolveContained(root, op.repo, vars), ["remote", "set-url", op.remote || "origin", op.url]);
      } else if (kind === "write-file") {
        const p = resolveContained(root, op.path, vars);
        fs.mkdirSync(path.dirname(p), { recursive: true });
        fs.writeFileSync(p, op.content ?? "content\n");
      } else if (kind === "create-dir") {
        const p = resolveContained(root, op.path, vars);
        fs.mkdirSync(p, { recursive: true });
        if (op.git_init) mustGit(p, ["init", "-q", "-b", "main"]);
      } else if (kind === "create-symlink") {
        const link = resolveContained(root, op.link, vars);
        const target = resolveContained(root, op.target, vars);
        fs.mkdirSync(path.dirname(link), { recursive: true });
        fs.symlinkSync(target, link);
      } else if (kind === "remove-path") {
        const p = resolveContained(root, op.path, vars);
        fs.rmSync(p, { recursive: true, force: true });
      } else if (kind === "remove-worktree") {
        mustGit(resolveContained(root, op.repo, vars), ["worktree", "remove", "--force", resolveContained(root, op.path, vars)]);
      } else if (kind === "prune-worktree") {
        mustGit(resolveContained(root, op.repo, vars), ["worktree", "prune"]);
      } else {
        throw new Error(`unsupported fixture op: ${kind}`);
      }
    }
  };
  const tomlVal = (val, vars) => {
    if (typeof val === "boolean") return val ? "true" : "false";
    if (typeof val === "number") return String(val);
    if (typeof val === "string") return JSON.stringify(expand(val, vars));
    if (Array.isArray(val)) return `[${val.map((x) => tomlVal(x, vars)).join(", ")}]`;
    throw new Error(`unsupported TOML value: ${JSON.stringify(val)}`);
  };
  const writeConfig = (cfgHome, cfg, vars) => {
    const dir = path.join(cfgHome, "brot");
    fs.mkdirSync(dir, { recursive: true });
    const lines = [
      "[clean]",
      `policy = ${JSON.stringify(cfg.clean_policy || "auto")}`,
      "",
      "[guard]",
      `enabled = ${cfg.guard_enabled === false ? "false" : "true"}`,
      `mode = ${JSON.stringify(cfg.guard_mode || "off")}`,
    ];
    for (const cr of cfg.guard_custom_rules || []) {
      lines.push("", "[[guard.custom-rules]]");
      for (const [k, v] of Object.entries(cr)) lines.push(`${k} = ${tomlVal(v, vars)}`);
    }
    if (cfg.guard_rules && Object.keys(cfg.guard_rules).length) {
      lines.push("", "[guard.rules]");
      for (const [k, v] of Object.entries(cfg.guard_rules)) lines.push(`${JSON.stringify(k)} = ${JSON.stringify(v)}`);
    }
    if (
      "close_enabled" in cfg ||
      (cfg.close_custom_rules && cfg.close_custom_rules.length) ||
      (cfg.close_rules && Object.keys(cfg.close_rules).length)
    ) {
      lines.push("", "[close]");
      if ("close_enabled" in cfg) {
        lines.push(`enabled = ${cfg.close_enabled === false ? "false" : "true"}`);
      }
      for (const cr of cfg.close_custom_rules || []) {
        lines.push("", "[[close.custom-rules]]");
        for (const [k, v] of Object.entries(cr)) lines.push(`${k} = ${tomlVal(v, vars)}`);
      }
      if (cfg.close_rules && Object.keys(cfg.close_rules).length) {
        lines.push("", "[close.rules]");
        for (const [k, v] of Object.entries(cfg.close_rules)) lines.push(`${JSON.stringify(k)} = ${JSON.stringify(v)}`);
      }
    }
    lines.push("", "[recognize]", `enabled = ${cfg.recognize_enabled === false ? "false" : "true"}`);
    if (cfg.recognize_file_exclude_prefixes?.length) {
      const items = cfg.recognize_file_exclude_prefixes.map((p) => JSON.stringify(expand(p, vars))).join(", ");
      lines.push(`file-exclude-prefixes = [${items}]`);
    }
    for (const cr of cfg.recognize_custom_rules || []) {
      lines.push("", "[[recognize.custom-rules]]");
      for (const [k, v] of Object.entries(cr)) lines.push(`${k} = ${tomlVal(v, vars)}`);
    }
    if (cfg.recognize_rules && Object.keys(cfg.recognize_rules).length) {
      lines.push("", "[recognize.rules]");
      for (const [k, v] of Object.entries(cfg.recognize_rules)) lines.push(`${JSON.stringify(k)} = ${JSON.stringify(v)}`);
    }
    if (cfg.recognize_parse && Object.keys(cfg.recognize_parse).length) {
      lines.push("", "[recognize.parse]");
      for (const [k, v] of Object.entries(cfg.recognize_parse)) lines.push(`${JSON.stringify(k)} = ${v ? "true" : "false"}`);
    }
    for (const c of cfg.recognize_cloud || []) {
      lines.push("", "[[recognize.cloud]]", `pattern = ${JSON.stringify(c.pattern)}`, `type = ${JSON.stringify(c.type)}`);
    }
    if (cfg.deny_prefixes?.length || cfg.deny_paths?.length) {
      lines.push("", "[deny]");
      if (cfg.deny_prefixes?.length) {
        lines.push(`prefixes = [${cfg.deny_prefixes.map((p) => JSON.stringify(expand(p, vars))).join(", ")}]`);
      }
      if (cfg.deny_paths?.length) {
        lines.push(`paths = [${cfg.deny_paths.map((p) => JSON.stringify(expand(p, vars))).join(", ")}]`);
      }
    }
    fs.writeFileSync(path.join(dir, "brot_config.toml"), lines.join("\n") + "\n");
  };

  const queryDb = (dbPath, fn) => {
    const db = new DatabaseSync(dbPath, { readOnly: true, timeout: 5000 });
    try { return fn(db); } finally { db.close(); }
  };
  const maxEventId = (dbPath) => queryDb(dbPath, (db) => Number(db.prepare("SELECT COALESCE(MAX(id), 0) AS m FROM hook_events").get().m));
  const waitEvents = async (dbPath, afterId, wantCount, ctxLabel) => {
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline) {
      const rows = queryDb(dbPath, (db) =>
        db.prepare("SELECT harness, event, outcome FROM hook_events WHERE id > ? ORDER BY id").all(afterId),
      );
      if (rows.length >= wantCount) return rows;
      await new Promise((r) => setTimeout(r, 10));
    }
    const rows = queryDb(dbPath, (db) =>
      db.prepare("SELECT harness, event, outcome FROM hook_events WHERE id > ? ORDER BY id").all(afterId),
    );
    assert.fail(`${ctxLabel}: timed out waiting for ${wantCount} hook_events after id=${afterId}; got ${JSON.stringify(rows)}`);
  };
  const queryObjects = (dbPath) =>
    queryDb(dbPath, (db) =>
      db.prepare(
        "SELECT o.id, o.type, o.locator_key, o.status, o.needs_validation, " +
          "COALESCE((SELECT r.origin FROM registrations r WHERE r.object_id = o.id ORDER BY r.id DESC LIMIT 1), '') AS origin, " +
          "(SELECT s.harness_session_id FROM registrations r JOIN sessions s ON s.id = r.session_id " +
          " WHERE r.object_id = o.id ORDER BY r.id DESC LIMIT 1) AS owner " +
          "FROM objects o ORDER BY o.id",
      ).all(),
    );

  let scenariosRun = 0;
  let expectedOpencode = 0;
  let stepsRun = 0;
  try {
    if (path.isAbsolute(brotBin)) {
      process.env.PATH = `${path.dirname(brotBin)}:${process.env.PATH || ""}`;
    }
    for (const k of [...SESSION_VARS, ...GIT_SELECTING, "BROT_CONFIG", "XDG_CONFIG_DIRS"]) {
      delete process.env[k];
    }

    for (const file of files) {
      const doc = JSON.parse(fs.readFileSync(file, "utf8"));
      if (!doc.harnesses.includes("opencode")) continue;
      expectedOpencode++;

      const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "brot-oc-v2-"));
      const root = fs.realpathSync(tmp);
      let teardown = null;
      let ctx = null;
      try {
        const home = path.join(root, "home");
        const repoShort = (doc.world?.repo_name || "acme/web-app").split("/").pop();
        const repo = path.join(home, "src", repoShort);
        const scratch = path.join(home, "scratch");
        const outside = path.join(home, "outside");
        const excluded = path.join(home, "excluded");
        const denyDir = path.join(home, "protected");
        const cfgHome = path.join(home, ".config");
        const stateHome = path.join(home, ".local", "state");
        const dataHome = path.join(home, ".local", "share");
        const db = path.join(dataHome, "brot", "brot.db");
        for (const d of [repo, scratch, outside, excluded, denyDir, cfgHome, stateHome, dataHome]) {
          fs.mkdirSync(d, { recursive: true });
        }
        const vars = {
          "{{HOME}}": home,
          "{{REPO}}": repo,
          "{{SCRATCH}}": scratch,
          "{{OUTSIDE}}": outside,
          "{{EXCLUDED}}": excluded,
          "{{DENY_DIR}}": denyDir,
        };

        mustGit(repo, ["init", "-q", "-b", "main"]);
        fs.writeFileSync(path.join(repo, "README.md"), "# synthetic\n");
        mustGit(repo, ["add", "README.md"]);
        mustGit(repo, ["commit", "-q", "-m", "init"]);
        if (doc.world?.with_bare_remote) {
          const bare = path.join(root, "origin.git");
          fs.mkdirSync(bare, { recursive: true });
          mustGit(bare, ["init", "-q", "--bare", "-b", "main"]);
          mustGit(repo, ["remote", "add", "origin", bare]);
          mustGit(repo, ["push", "-q", "-u", "origin", "main"]);
        } else {
          mustGit(repo, ["remote", "add", "origin", doc.world?.remote_url || "https://github.com/acme/web-app.git"]);
        }
        for (const ef of doc.world?.extra_files || []) {
          const p = resolveContained(root, ef.path, vars);
          fs.mkdirSync(path.dirname(p), { recursive: true });
          fs.writeFileSync(p, ef.content ?? "seed\n");
        }

        const baseCfg = doc.config || {};
        writeConfig(cfgHome, baseCfg, vars);
        let cfgOverridden = false;

        process.env.HOME = home;
        process.env.XDG_CONFIG_HOME = cfgHome;
        process.env.XDG_STATE_HOME = stateHome;
        process.env.XDG_DATA_HOME = dataHome;
        process.env.BROT_DB = db;

        const sessionIds = {
          main: "ses_EVAL0000000000000000000001",
          cleared: "ses_EVAL0000000000000000000002",
          forked: "ses_EVAL0000000000000000000003",
        };
        let activeAlias = "main";

        const initRes = spawnSync(brotBin, ["doctor", "--fix"], {
          cwd: repo,
          env: { ...process.env, OPENCODE_SESSION_ID: sessionIds.main },
          stdio: "pipe",
        });
        assert.equal(initRes.status, 0, `${doc.id}: db init failed: ${initRes.stderr.toString()}`);

        const realPlugin = await freshPlugin(`corpus-${scenariosRun}-${Date.now()}`);
        ctx = pushableCtx({ directory: repo });
        teardown = await realPlugin.setup(ctx);

        const findObjId = (spec) => {
          const [, ty, needle] = spec.split(":");
          const row = queryObjects(db).find((o) => o.type === ty && o.locator_key.includes(needle));
          assert.ok(row, `${doc.id}: could not resolve ${spec}`);
          return `obj_${row.id}`;
        };

        for (const step of doc.steps) {
          if (step.only_harnesses && !step.only_harnesses.includes("opencode")) continue;
          const label = `opencode-layer-c ${doc.id}::${step.id}`;
          const expect = step.expect || {};
          if (step.config_override) {
            writeConfig(cfgHome, step.config_override, vars);
            cfgOverridden = true;
          } else if (cfgOverridden) {
            writeConfig(cfgHome, baseCfg, vars);
            cfgOverridden = false;
          }

          const wantOutcome = expect.hook_outcome_by_harness?.opencode || expect.hook_outcome || "ok";
          stepsRun++;

          if (step.kind === "session-start") {
            if (step.session_alias) activeAlias = step.session_alias;
            const sid = sessionIds[activeAlias];
            const before = maxEventId(db);
            ctx.pushEvent({
              type: "session.created",
              location: { directory: repo },
              data: { sessionID: sid, location: { directory: repo } },
            });
            const rows = await waitEvents(db, before, 1, label);
            assert.equal(rows[0].outcome, wantOutcome, `${label}: outcome`);
            if (expect.stdout_contains?.length) {
              await new Promise((r) => setTimeout(r, 20));
              const sysEv = { sessionID: sid, system: [] };
              ctx.hooks["session.context"](sysEv);
              const joined = sysEv.system.map((x) => x.text).join("\n");
              for (const n of expect.stdout_contains) {
                assert.ok(joined.includes(n), `${label}: SessionStart context missing '${n}'; got '${joined}'`);
              }
            }
          } else if (step.kind === "session-fork") {
            const parentSid = sessionIds[activeAlias];
            if (step.session_alias) activeAlias = step.session_alias;
            const child = sessionIds[activeAlias];
            const before = maxEventId(db);
            await ctx.hooks["session.fork"]({ sessionID: child, forkedFrom: parentSid, directory: repo });
            const rows = await waitEvents(db, before, 1, label);
            assert.equal(rows[0].event, "session-forked", `${label}: event`);
            assert.equal(rows[0].outcome, wantOutcome, `${label}: outcome`);
            if (expect.verify_forked_from_link) {
              const links = queryDb(db, (d) =>
                d
                  .prepare(
                    "SELECT s1.harness_session_id AS c, s2.harness_session_id AS p " +
                      "FROM session_links l JOIN sessions s1 ON s1.id=l.src JOIN sessions s2 ON s2.id=l.dst " +
                      "WHERE l.kind='forked_from'",
                  )
                  .all(),
              );
              assert.ok(
                links.some((l) => l.c === child && l.p === parentSid),
                `${label}: missing forked_from link ${child}->${parentSid}`,
              );
            }
          } else if (step.kind === "subagent-start") {
            const subId = step.subagent_id;
            const parent = sessionIds[activeAlias];
            const before = maxEventId(db);
            ctx.pushEvent({
              type: "session.created",
              location: { directory: repo },
              data: { sessionID: subId, parentID: parent, location: { directory: repo } },
            });
            const rows = await waitEvents(db, before, 1, label);
            assert.equal(rows[0].outcome, wantOutcome, `${label}: outcome`);
            if (expect.verify_exact_spawned_link) {
              const links = queryDb(db, (d) =>
                d
                  .prepare(
                    "SELECT p.harness_session_id AS p, c.harness_session_id AS c " +
                      "FROM session_links l JOIN sessions p ON p.id=l.src JOIN sessions c ON c.id=l.dst " +
                      "WHERE l.kind='spawned'",
                  )
                  .all(),
              );
              assert.ok(links.some((l) => l.p === parent && l.c === subId), `${label}: missing spawned link ${parent}->${subId}`);
            }
          } else if (step.kind === "subagent-stop") {
            const before = maxEventId(db);
            ctx.pushEvent({ type: "session.execution.succeeded", data: { sessionID: step.subagent_id } });
            const rows = await waitEvents(db, before, 1, label);
            assert.equal(rows[0].event, "execution-ended", `${label}: event`);
            assert.equal(rows[0].outcome, wantOutcome, `${label}: outcome`);
          } else if (step.kind === "post-compact") {
            const sid = sessionIds[activeAlias];
            const before = maxEventId(db);
            ctx.pushEvent({ type: "session.compaction.ended", data: { sessionID: sid } });
            const rows = await waitEvents(db, before, 1, label);
            assert.equal(rows[0].event, "post-compact", `${label}: event`);
            assert.equal(rows[0].outcome, wantOutcome, `${label}: outcome`);
            await new Promise((r) => setTimeout(r, 20));
            const sysEv = { sessionID: sid, system: [] };
            ctx.hooks["session.context"](sysEv);
            const joined = sysEv.system.map((x) => x.text).join("\n");
            for (const n of expect.stdout_contains || []) {
              assert.ok(joined.includes(n), `${label}: post-compact context missing '${n}'; got '${joined}'`);
            }
          } else if (step.kind === "session-end") {
            const sid = step.unstarted ? "ses_UNSTARTED000000000000001" : sessionIds[activeAlias];
            const before = maxEventId(db);
            ctx.pushEvent({ type: "session.deleted", data: { sessionID: sid } });
            const rows = await waitEvents(db, before, 1, label);
            assert.equal(rows[0].event, "session-deleted", `${label}: event`);
            assert.equal(rows[0].outcome, wantOutcome, `${label}: outcome`);
            if (expect.session_liveness_by_harness?.opencode) {
              const live = queryDb(db, (d) =>
                d.prepare("SELECT liveness FROM sessions WHERE harness='opencode' AND harness_session_id=?").get(sid)?.liveness,
              );
              assert.equal(live, expect.session_liveness_by_harness.opencode, `${label}: liveness`);
            }
          } else if (step.kind === "shell") {
            const cmd = expand(step.command, vars);
            const cwd = expand(step.cwd || "{{REPO}}", vars);
            const runPre = Boolean(step.run_pre_tool);
            const skipPost = Boolean(step.skip_post_tool);
            if (runPre && step.fixture_ops) applyFixtureOps(root, step.fixture_ops, vars);
            let preBlocked = false;
            if (runPre) {
              const sid = sessionIds[activeAlias];
              const before = maxEventId(db);
              let thrown = null;
              try {
                await ctx.hooks["tool.execute.before"]({
                  sessionID: sid,
                  tool: "shell",
                  input: { command: cmd, workdir: cwd },
                });
              } catch (err) {
                thrown = err;
              }
              const rows = await waitEvents(db, before, 1, label);
              assert.equal(rows[0].event, "pre-tool", `${label}: pre-tool event`);
              assert.equal(rows[0].outcome, wantOutcome, `${label}: pre-tool outcome`);

              const wantDec = expect.pre_tool_decision;
              if (wantDec === "block") {
                assert.ok(thrown instanceof Error, `${label}: expected pre-tool deny throw`);
                for (const rid of expect.pre_tool_rule_ids || []) {
                  assert.ok(thrown.message.includes(rid), `${label}: deny error missing '${rid}': ${thrown.message}`);
                }
                preBlocked = true;
              } else if (wantDec === "warn") {
                assert.equal(thrown, null, `${label}: warn mode must not throw`);
                const sysEv = { sessionID: sid, system: [] };
                ctx.hooks["session.context"](sysEv);
                const msg = sysEv.system.map((x) => x.text).join("\n");
                for (const rid of expect.pre_tool_rule_ids || []) {
                  assert.ok(msg.includes(rid), `${label}: warn context missing '${rid}': ${msg}`);
                }
              } else if (wantDec === "allow") {
                assert.equal(thrown, null, `${label}: allow must not throw`);
              }
            }
            if (preBlocked || skipPost) continue;

            if (!runPre && step.fixture_ops) applyFixtureOps(root, step.fixture_ops, vars);
            const beforeObjs = queryObjects(db);
            const beforeEv = maxEventId(db);
            const beforeAction = queryDb(db, (d) =>
              Number(d.prepare("SELECT COALESCE(MAX(id), 0) AS m FROM action_log").get().m),
            );
            const sid = step.subagent_id || sessionIds[activeAlias];
            const failed = Boolean(step.failed);
            const stdoutStr = expand(step.stdout || "", vars);
            const payload = {
              sessionID: sid,
              tool: "shell",
              status: failed ? "error" : "completed",
              input: { command: cmd, workdir: cwd },
              result: {
                output: { exitCode: failed ? 1 : 0, output: stdoutStr },
                metadata: { exit: failed ? 1 : 0 },
              },
            };
            if (step.oversized_bytes) {
              // Pad command comment so the exact `"v": 2` stdin envelope written by `brot.js`
              // hits `step.oversized_bytes` (1,048,576 vs 1,048,577 bytes) to the single byte.
              const prefix = `${cmd} # `;
              const sampleEnv = {
                v: 2,
                session: sid,
                instance_id: "00000000-0000-4000-8000-000000000000",
                cwd: repo,
                pid: process.pid,
                event: "tool-after",
                evidence: {
                  kind: "shell",
                  command: prefix,
                  cwd,
                  exit_code: failed ? 1 : 0,
                  failed,
                  exit_known: true,
                  ...(stdoutStr ? { output: stdoutStr } : {}),
                },
                harness_fields: {
                  tool: "shell",
                  status: failed ? "error" : "completed",
                },
              };
              const tplLen = Buffer.byteLength(JSON.stringify(sampleEnv), "utf8");
              payload.input.command = prefix + "x".repeat(Number(step.oversized_bytes) - tplLen);
            }
            await ctx.hooks["tool.execute.after"](payload);
            let rows = await waitEvents(db, beforeEv, 1, label);
            if (!rows.some((r) => r.event === "tool-after")) {
              rows = await waitEvents(db, beforeEv, rows.length + 1, label);
            }
            const toolRow = rows.find((r) => r.event === "tool-after");
            assert.ok(toolRow, `${label}: missing tool-after event row in ${JSON.stringify(rows)}`);
            assert.equal(toolRow.outcome, wantOutcome, `${label}: tool-after outcome`);
            if (expect.hook_log_contains) {
              const hookLog = fs.readFileSync(path.join(stateHome, "brot", "hook.log"), "utf8");
              assert.ok(
                hookLog.includes(expect.hook_log_contains),
                `${label}: hook.log missing '${expect.hook_log_contains}': ${hookLog}`,
              );
            }

            const added = queryObjects(db).slice(beforeObjs.length);
            const wantList = expect.objects_added_by_harness?.opencode ?? expect.objects_added;
            if (wantList) {
              assert.equal(added.length, wantList.length, `${label}: object count mismatch: ${JSON.stringify(added)}`);
              for (let i = 0; i < wantList.length; i++) {
                assert.equal(added[i].type, wantList[i].type, `${label}: type`);
                assert.ok(added[i].locator_key.includes(wantList[i].match), `${label}: match`);
                assert.ok(added[i].origin.endsWith(`:${wantList[i].rule}`), `${label}: rule`);
                if (expect.needs_validation) {
                  assert.equal(added[i].needs_validation, 1, `${label}: expected needs_validation=1`);
                }
                if (expect.registered_by_child && step.subagent_id) {
                  assert.equal(added[i].owner, step.subagent_id, `${label}: child registration owner`);
                }
              }
            } else if (expect.zero_new_objects) {
              assert.equal(added.length, 0, `${label}: expected 0 new objects, got ${JSON.stringify(added)}`);
            }
            for (const item of expect.objects_closed || []) {
              const oid = Number(findObjId(item.spec).replace("obj_", ""));
              const row = queryDb(db, (d) =>
                d
                  .prepare(
                    "SELECT status, close_verified, close_rule, close_prior_status, close_bypass, observed_state, observed_confidence, ledger_state FROM objects WHERE id = ?",
                  )
                  .get(oid),
              );
              if (item.verified === "unverified") {
                assert.equal(row.status, item.prior_status ?? "active", `${label}: unverified closed status for ${item.spec}`);
                assert.equal(row.ledger_state, "none", `${label}: unverified ledger_state for ${item.spec}`);
                assert.equal(row.observed_state, "absent", `${label}: unverified observed_state for ${item.spec}`);
                assert.equal(row.observed_confidence, "unverified", `${label}: unverified observed_confidence for ${item.spec}`);
              } else {
                assert.equal(row.status, "cleaned", `${label}: closed status for ${item.spec}`);
                assert.equal(row.ledger_state, "disposed", `${label}: verified ledger_state for ${item.spec}`);
                assert.equal(row.observed_state, "absent", `${label}: verified observed_state for ${item.spec}`);
                assert.equal(row.observed_confidence, "verified", `${label}: verified observed_confidence for ${item.spec}`);
              }
              assert.equal(row.close_verified, item.verified, `${label}: close_verified for ${item.spec}`);
              assert.equal(row.close_rule, item.rule_code, `${label}: close_rule for ${item.spec}`);
              if (item.prior_status !== undefined) {
                assert.equal(row.close_prior_status, item.prior_status, `${label}: close_prior_status for ${item.spec}`);
              }
              if (item.bypass !== undefined) {
                assert.equal(Boolean(row.close_bypass), Boolean(item.bypass), `${label}: close_bypass for ${item.spec}`);
              }
              const newDetails = queryDb(db, (d) =>
                d.prepare("SELECT detail FROM action_log WHERE id > ? AND object_id = ? AND action = 'clean-hook'").all(beforeAction, oid),
              );
              const matchedRule = newDetails.some((r) => {
                try {
                  return JSON.parse(r.detail)?.rule_code === item.rule_code;
                } catch {
                  return false;
                }
              });
              assert.ok(matchedRule, `${label}: missing new clean-hook action_log (${item.rule_code}) for ${item.spec}`);
            }
            for (const [spec, wantSt] of Object.entries(expect.objects_still_status || {})) {
              const oid = Number(findObjId(spec).replace("obj_", ""));
              const row = queryDb(db, (d) => d.prepare("SELECT status, close_rule FROM objects WHERE id = ?").get(oid));
              assert.equal(row.status, wantSt, `${label}: still status for ${spec}`);
              assert.equal(row.close_rule, null, `${label}: close_rule should be null for ${spec}`);
            }
          } else if (step.kind === "location-shutdown") {
            const sid = sessionIds[activeAlias];
            const before = maxEventId(db);
            ctx.pushEvent({ type: "location.shutdown", location: { directory: repo } });
            const rows = await waitEvents(db, before, 1, label);
            assert.equal(rows[0].event, "location-shutdown", `${label}: event`);
            assert.equal(rows[0].outcome, wantOutcome, `${label}: outcome`);
            if (expect.session_liveness_by_harness?.opencode) {
              const live = queryDb(db, (d) =>
                d.prepare("SELECT liveness FROM sessions WHERE harness='opencode' AND harness_session_id=?").get(sid)?.liveness,
              );
              assert.equal(live, expect.session_liveness_by_harness.opencode, `${label}: liveness`);
            }
          } else if (step.kind === "file-write") {
            const p = expand(step.path, vars);
            const callId = `write-${stepsRun}`;
            const sid = sessionIds[activeAlias];
            await ctx.hooks["tool.execute.before"]({
              sessionID: sid,
              callID: callId,
              tool: "write",
              input: { path: p, content: "hi\n" },
            });
            if (step.fixture_ops) applyFixtureOps(root, step.fixture_ops, vars);
            const beforeObjs = queryObjects(db);
            const beforeEv = maxEventId(db);
            await ctx.hooks["tool.execute.after"]({
              sessionID: sid,
              callID: callId,
              tool: "write",
              status: "completed",
              input: { path: p, content: "hi\n" },
              result: { output: `Created file: ${path.basename(p)}` },
            });
            let rows = await waitEvents(db, beforeEv, 1, label);
            if (!rows.some((r) => r.event === "tool-after")) {
              rows = await waitEvents(db, beforeEv, rows.length + 1, label);
            }
            assert.equal(rows.find((r) => r.event === "tool-after").outcome, wantOutcome, `${label}: outcome`);
            const added = queryObjects(db).slice(beforeObjs.length);
            const wantList = expect.objects_added_by_harness?.opencode ?? expect.objects_added;
            if (wantList) {
              assert.equal(added.length, wantList.length, `${label}: object count mismatch: ${JSON.stringify(added)}`);
              for (let i = 0; i < wantList.length; i++) {
                assert.equal(added[i].type, wantList[i].type, `${label}: type`);
                assert.ok(added[i].locator_key.includes(wantList[i].match), `${label}: match`);
                assert.ok(added[i].origin.endsWith(`:${wantList[i].rule}`), `${label}: rule`);
              }
            } else if (expect.zero_new_objects) {
              assert.equal(added.length, 0, `${label}: expected 0 new objects, got ${JSON.stringify(added)}`);
            }
          } else if (step.kind === "brot-cli") {
            if (step.fixture_ops) applyFixtureOps(root, step.fixture_ops, vars);
            const args = step.args.map((a) =>
              a.startsWith("@obj:") ? findObjId(a) : a.startsWith("@blk:") ? `blk_${a.slice(5)}` : expand(a, vars),
            );
            const res = spawnSync(brotBin, args, {
              cwd: repo,
              env: { ...process.env, OPENCODE_SESSION_ID: sessionIds[activeAlias] },
              stdio: "pipe",
            });
            const combined = `${res.stdout.toString()}\n${res.stderr.toString()}`;
            if (expect.exit_code !== undefined) {
              assert.equal(res.status, expect.exit_code, `${label}: brot ${args.join(" ")} exit=${res.status}\n${combined}`);
            }
            if (expect.error_code) {
              assert.ok(combined.includes(expect.error_code), `${label}: missing ${expect.error_code}\n${combined}`);
            }
            const stdoutText = res.stdout.toString();
            for (const needle of expect.stdout_contains || []) {
              assert.ok(stdoutText.includes(needle), `${label}: stdout missing ${needle}\n${stdoutText}`);
            }
            for (const needle of expect.stdout_not_contains || []) {
              assert.ok(!stdoutText.includes(needle), `${label}: stdout unexpectedly contained ${needle}\n${stdoutText}`);
            }
            for (const spec of expect.needs_validation_cleared || []) {
              const oid = Number(findObjId(spec).replace("obj_", ""));
              const row = queryObjects(db).find((o) => o.id === oid);
              assert.ok(row, `${label}: object exists for ${spec}`);
              assert.equal(row.needs_validation, 0, `${label}: expected needs_validation=0 for ${spec}`);
            }
            for (const [spec, wantSt] of Object.entries(expect.object_status || {})) {
              const oid = Number(findObjId(spec).replace("obj_", ""));
              const row = queryObjects(db).find((o) => o.id === oid);
              assert.equal(row.status, wantSt, `${label}: status for ${spec}`);
            }
            for (const pTmpl of expect.path_exists || []) {
              assert.ok(fs.existsSync(resolveContained(root, pTmpl, vars)), `${label}: path exists ${pTmpl}`);
            }
            for (const pTmpl of expect.path_absent || []) {
              assert.ok(!fs.existsSync(resolveContained(root, pTmpl, vars)), `${label}: path absent ${pTmpl}`);
            }
            for (const b of expect.branch_exists || []) {
              const ref = b.startsWith("refs/") ? b : `refs/heads/${b}`;
              const chk = spawnSync("git", ["-C", repo, "show-ref", "--verify", "--quiet", ref], { env: gitEnv() });
              assert.equal(chk.status, 0, `${label}: expected branch ${ref} to exist`);
            }
            for (const b of expect.branch_absent || []) {
              const ref = b.startsWith("refs/") ? b : `refs/heads/${b}`;
              const chk = spawnSync("git", ["-C", repo, "show-ref", "--verify", "--quiet", ref], { env: gitEnv() });
              assert.notEqual(chk.status, 0, `${label}: expected branch ${ref} to be absent`);
            }
            if (expect.backup_ref_exists) {
              const refs = execFileSync("git", ["-C", repo, "for-each-ref", "--format=%(refname)", "refs/brot/backup/"], { env: gitEnv(), encoding: "utf8" }).trim();
              assert.ok(refs.length > 0, `${label}: expected at least one refs/brot/backup/* ref`);
            }
            for (const [pTmpl, body] of Object.entries(expect.file_content_equals || {})) {
              assert.equal(fs.readFileSync(resolveContained(root, pTmpl, vars), "utf8"), body, `${label}: file bytes`);
            }
          } else {
            assert.fail(`${label}: unhandled step kind ${step.kind}`);
          }
        }
        scenariosRun++;
      } finally {
        if (ctx) ctx.close();
        if (teardown) await teardown();
        fs.rmSync(tmp, { recursive: true, force: true });
      }
    }
    assert.equal(scenariosRun, expectedOpencode, `expected all ${expectedOpencode} OpenCode scenarios to run, ran ${scenariosRun}`);
    assert.ok(scenariosRun >= 25, `expected >= 25 OpenCode scenarios to run, ran ${scenariosRun}`);
    assert.ok(stepsRun >= 100, `expected >= 100 OpenCode steps replayed, ran ${stepsRun}`);
  } finally {
    globalThis.Bun = savedBun;
    for (const k of Object.keys(process.env)) {
      if (!(k in savedEnv)) delete process.env[k];
    }
    Object.assign(process.env, savedEnv);
  }
});
