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
const tick = () => new Promise((r) => setTimeout(r, 10));
const names = () => calls.map((c) => c.argv.join(" "));

test("package.json declares valid ESM OpenCode plugin packaging", () => {
  const pkg = JSON.parse(readFileSync(resolve(opencodeDir, "package.json"), "utf8"));
  assert.equal(pkg.name, "brot-opencode");
  assert.equal(pkg.type, "module");
  assert.equal(pkg.exports["."], "./brot.js");
  assert.ok(typeof pkg.version === "string" && pkg.version.length > 0);
  assert.deepEqual(pkg.files, ["brot.js"]);
});

test("every call uses the literal argv brot doctor recognises and sets PLUGIN_ROOT", async () => {
  calls.length = 0;
  const savedRoot = process.env.PLUGIN_ROOT;
  delete process.env.PLUGIN_ROOT;
  try {
    const ctx = fakeCtx([
      { type: "session.created", data: { sessionID: "child", parentID: "root" } },
      { type: "session.execution.started", data: { sessionID: "root" } },
      { type: "session.execution.interrupted", data: { sessionID: "root" } },
      { type: "session.deleted", data: { sessionID: "root" } },
      { type: "session.idle", data: { sessionID: "root" } },
    ]);
    await plugin.setup(ctx);
    await tick();
    assert.deepEqual(names(), [
      "brot hook opencode session-created",
      "brot hook opencode execution-ended",
      "brot hook opencode session-deleted",
    ]);
    assert.equal(calls[0].payload.data.parentID, "root");
    for (const c of calls) {
      assert.equal(c.opts.env.PLUGIN_ROOT, opencodeDir);
    }
  } finally {
    if (savedRoot !== undefined) process.env.PLUGIN_ROOT = savedRoot;
  }
});

test("first tool of a root session starts it, adds directory, and injects context once", async () => {
  calls.length = 0;
  const ctx = fakeCtx([]);
  await plugin.setup(ctx);
  await ctx.hooks["tool.execute.after"]({ sessionID: "r1", tool: "shell", input: { command: "ls" } });
  await ctx.hooks["tool.execute.after"]({ sessionID: "r1", tool: "write", input: { path: "a" } });
  await tick();
  assert.deepEqual(names(), [
    "brot hook opencode session-created",
    "brot hook opencode tool-after",
    "brot hook opencode tool-after",
  ]);
  assert.deepEqual(calls[0].payload, { data: { sessionID: "r1" }, directory: "/w" });
  assert.equal(calls[1].payload.directory, "/w");
  const e = { sessionID: "r1", system: [] };
  ctx.hooks["session.context"](e);
  ctx.hooks["session.context"](e);
  assert.deepEqual(e.system, [{ type: "text", text: "2 blockers cleared" }]);
});

test("pre-tool only for the shell tool; fork forwards sessionID, forkedFrom, and directory", async () => {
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
  assert.equal(calls[0].payload.directory, "/w");
  assert.deepEqual(calls[1].payload, {
    sessionID: "f1",
    forkedFrom: "parent-1",
    directory: "/fork-dir",
  });
  // Later shell tool without input.workdir uses the forked session's remembered directory.
  await ctx.hooks["tool.execute.before"]({ sessionID: "f1", tool: "shell", input: { command: "ls" } });
  assert.equal(calls[2].payload.directory, "/fork-dir");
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
  assert.deepEqual(calls[0].payload, { sessionID: "f2", directory: "/w" });
});

test("session.forked event is forwarded and deduplicated with session.hook('fork')", async () => {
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
  assert.equal(calls[0].payload.data.parentID, "orig-3");
});

test("per-session directory is tracked from session.created and cleaned up on session.deleted", async () => {
  const p = await freshPlugin("session-dirs-cleanup");
  calls.length = 0;
  const ctx = fakeCtx(
    [
      {
        type: "session.created",
        data: { sessionID: "s-dir", location: { directory: "/proj-a" } },
      },
    ],
    { directory: "/default-dir" },
  );
  await p.setup(ctx);
  await tick();
  await ctx.hooks["tool.execute.before"]({
    sessionID: "s-dir",
    tool: "shell",
    input: { command: "ls" },
  });
  assert.equal(calls.at(-1).payload.directory, "/proj-a");

  // Delete cleans up pending context and remembered directory.
  const ctx2 = fakeCtx([{ type: "session.deleted", data: { sessionID: "s-dir" } }], {
    directory: "/default-dir",
  });
  await p.setup(ctx2);
  await tick();
  const e = { sessionID: "s-dir", system: [] };
  ctx2.hooks["session.context"](e);
  assert.deepEqual(e.system, []);
  await ctx2.hooks["tool.execute.before"]({
    sessionID: "s-dir",
    tool: "shell",
    input: { command: "ls" },
  });
  assert.equal(calls.at(-1).payload.directory, "/default-dir");
});

test("a missing brot never throws into OpenCode", async () => {
  failSpawn = true;
  const ctx = fakeCtx([{ type: "session.deleted", data: { sessionID: "x" } }]);
  await plugin.setup(ctx);
  await ctx.hooks["tool.execute.after"]({ sessionID: "r9", tool: "shell" });
  await ctx.hooks["session.fork"]({ sessionID: "f9" });
  await tick();
  failSpawn = false;
});

// P18: clearedFrom on a new root session, only when exactly one other live
// root exists in this plugin instance. A fresh module copy per test keeps the
// module-level session state separate.
async function freshPlugin(tag) {
  return (await import(`../plugins/brot/opencode/brot.js?p18=${tag}`)).default;
}

test("a /clear in one window names the session it replaced", async () => {
  const p = await freshPlugin("one-window");
  calls.length = 0;
  const ctx = fakeCtx([
    { type: "session.created", data: { sessionID: "A" } },
    { type: "session.created", data: { sessionID: "B" } },
    { type: "session.created", data: { sessionID: "C" } },
  ]);
  await p.setup(ctx);
  await tick();
  const created = calls.filter((c) => c.argv[3] === "session-created").map((c) => c.payload);
  assert.equal(created[0].clearedFrom, undefined);
  assert.equal(created[1].clearedFrom, "A");
  assert.equal(created[2].clearedFrom, "B");
});

test("two live roots in one server send no clearedFrom", async () => {
  const p = await freshPlugin("shared-server");
  calls.length = 0;
  const ctx = fakeCtx([{ type: "session.created", data: { sessionID: "X" } }]);
  await p.setup(ctx);
  await tick(); // X's session.created is handled first, as a real server sends it
  // A second window's session shows up through its first tool event.
  await ctx.hooks["tool.execute.after"]({ sessionID: "Y", tool: "shell" });
  await tick();
  const ctx2 = fakeCtx([{ type: "session.created", data: { sessionID: "Z" } }]);
  await p.setup(ctx2);
  await tick();
  const z = calls
    .filter((c) => c.argv[3] === "session-created")
    .map((c) => c.payload)
    .at(-1);
  assert.equal(z.data.sessionID, "Z");
  assert.equal(z.clearedFrom, undefined);
});

test("a deleted root is not taken as the one /clear replaced", async () => {
  const p = await freshPlugin("deleted");
  calls.length = 0;
  const ctx = fakeCtx([
    { type: "session.created", data: { sessionID: "A" } },
    { type: "session.deleted", data: { sessionID: "A" } },
    { type: "session.created", data: { sessionID: "B" } },
  ]);
  await p.setup(ctx);
  await tick();
  const b = calls
    .filter((c) => c.argv[3] === "session-created")
    .map((c) => c.payload)
    .at(-1);
  assert.equal(b.clearedFrom, undefined);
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
          tool: "shell",
          input: { command: "rm -rf /w/scratch" },
        }),
      (err) =>
        err instanceof Error &&
        err.message === "tracked object obj_1; run brot object clean obj_1",
    );
    assert.deepEqual(names(), ["brot hook opencode pre-tool"]);
    assert.equal(calls[0].payload.directory, "/w");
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

test("session.compaction.ended forwards post-compact and injects context", async () => {
  const p = await freshPlugin("post-compact");
  calls.length = 0;
  const ctx = fakeCtx([{ type: "session.compaction.ended", data: { sessionID: "c1" } }]);
  await p.setup(ctx);
  await tick();
  assert.deepEqual(names(), ["brot hook opencode post-compact"]);
  assert.deepEqual(calls[0].payload, {
    type: "session.compaction.ended",
    data: { sessionID: "c1" },
  });
  const e = { sessionID: "c1", system: [] };
  ctx.hooks["session.context"](e);
  assert.deepEqual(e.system, [{ type: "text", text: "1 tracked object after compaction" }]);
});

test("multi-repo server isolates clearedFrom per directory and forwards forkedFrom/shutdown/write-prestat", async () => {
  const fsMod = await import("node:fs");
  const osMod = await import("node:os");
  const pathMod = await import("node:path");
  const p = await freshPlugin("pr2-hardening");
  calls.length = 0;

  // 1. Cross-repo clearedFrom isolation.
  const ctxA = fakeCtx([{ type: "session.created", data: { sessionID: "repoA-1" } }], { directory: "/repo-a" });
  const disposeA = await p.setup(ctxA);
  await tick();
  const ctxB = fakeCtx([{ type: "session.created", data: { sessionID: "repoB-1" } }], { directory: "/repo-b" });
  await p.setup(ctxB);
  await tick();
  const createdB = calls.filter((c) => c.argv[3] === "session-created").at(-1).payload;
  assert.equal(createdB.data.sessionID, "repoB-1");
  assert.equal(createdB.clearedFrom, undefined, "different repo must never inherit clearedFrom");

  // 2. Live fork passes forkedFrom via ctx.session.get + directory.
  const ctxFork = fakeCtx([], {
    directory: "/repo-c",
    sessionGet: async () => ({ fork_session_id: "orig-root" }),
  });
  await p.setup(ctxFork);
  await ctxFork.hooks["session.fork"]({ sessionID: "fork-child" });
  const forkCall = calls.filter((c) => c.argv[3] === "session-forked").at(-1).payload;
  assert.deepEqual(forkCall, { sessionID: "fork-child", forkedFrom: "orig-root", directory: "/repo-c" });

  // 3. write pre-stat sets existedBefore without spawning pre-tool brot.
  const tmpDir = fsMod.mkdtempSync(pathMod.join(osMod.tmpdir(), "brot-oc-stat-"));
  try {
    const newFile = pathMod.join(tmpDir, "fresh.txt");
    const existingFile = pathMod.join(tmpDir, "existing.txt");
    fsMod.writeFileSync(existingFile, "old\n");
    const ctxW = fakeCtx([], { directory: tmpDir });
    await p.setup(ctxW);
    const beforeCalls = calls.length;
    await ctxW.hooks["tool.execute.before"]({ sessionID: "w-sid", callID: "c1", tool: "write", input: { path: newFile } });
    await ctxW.hooks["tool.execute.before"]({ sessionID: "w-sid", callID: "c2", tool: "write", input: { path: existingFile } });
    assert.equal(calls.length, beforeCalls, "write pre-stat must not spawn brot");
    fsMod.writeFileSync(newFile, "new\n");
    await ctxW.hooks["tool.execute.after"]({ sessionID: "w-sid", callID: "c1", tool: "write", status: "completed", input: { path: newFile } });
    await ctxW.hooks["tool.execute.after"]({ sessionID: "w-sid", callID: "c2", tool: "write", status: "completed", input: { path: existingFile } });
    const afterWrites = calls.filter((c) => c.argv[3] === "tool-after").slice(-2);
    assert.equal(afterWrites[0].payload.existedBefore, false);
    assert.equal(afterWrites[1].payload.existedBefore, true);
  } finally {
    fsMod.rmSync(tmpDir, { recursive: true, force: true });
  }

  // 4. dispose forwards location-shutdown for active roots in that directory.
  disposeA();
  await tick();
  const shut = calls.filter((c) => c.argv[3] === "location-shutdown");
  assert.ok(shut.some((c) => c.payload.sessionID === "repoA-1" && c.payload.directory === "/repo-a"));

  // 5. pendingContext caps at 4 entries across compaction loops.
  const ctxLoop = fakeCtx(
    Array.from({ length: 8 }, () => ({ type: "session.compaction.ended", data: { sessionID: "loop-s" } })),
    { directory: "/repo-loop" },
  );
  await p.setup(ctxLoop);
  await tick();
  const eLoop = { sessionID: "loop-s", system: [] };
  ctxLoop.hooks["session.context"](eLoop);
  assert.equal(eLoop.system[0].text.split("\n").length, 4);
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
      for (const [k, v] of Object.entries(cfg.recognize_parse)) lines.push(`${k} = ${v ? "true" : "false"}`);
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

  // Controllable event stream so we can push real OpenCode bus events step by step!
  function liveCtx(repoDir) {
    const hooks = {};
    const queue = [];
    let waiter = null;
    let closed = false;
    return {
      hooks,
      location: { directory: repoDir },
      pushEvent(ev) {
        if (waiter) { const w = waiter; waiter = null; w(ev); }
        else queue.push(ev);
      },
      close() {
        closed = true;
        if (waiter) { const w = waiter; waiter = null; w(null); }
      },
      event: {
        subscribe: () => (async function* () {
          while (true) {
            if (queue.length) { yield queue.shift(); continue; }
            if (closed) return;
            const next = await new Promise((r) => (waiter = r));
            if (next === null) return;
            yield next;
          }
        })(),
      },
      tool: { hook: (n, f) => (hooks["tool." + n] = f) },
      session: { hook: (n, f) => (hooks["session." + n] = f) },
    };
  }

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

        const realPlugin = await freshPlugin(`v2-${scenariosRun}-${Date.now()}`);
        ctx = liveCtx(repo);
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
              // Give keepContext microtask a turn after hook_events commit.
              await new Promise((r) => setTimeout(r, 20));
              const sysEv = { sessionID: sid, system: [] };
              ctx.hooks["session.context"](sysEv);
              const joined = sysEv.system.map((x) => x.text).join("\n");
              for (const n of expect.stdout_contains) {
                assert.ok(joined.includes(n), `${label}: SessionStart context missing '${n}'; got '${joined}'`);
              }
            }
          } else if (step.kind === "session-fork") {
            if (step.session_alias) activeAlias = step.session_alias;
            const child = sessionIds[activeAlias];
            const before = maxEventId(db);
            await ctx.hooks["session.fork"]({ sessionID: child });
            const rows = await waitEvents(db, before, 1, label);
            assert.equal(rows[0].event, "session-forked", `${label}: event`);
            assert.equal(rows[0].outcome, wantOutcome, `${label}: outcome`);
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
                d.prepare("SELECT p.harness_session_id AS p, c.harness_session_id AS c FROM session_links l JOIN sessions p ON p.id=l.src JOIN sessions c ON c.id=l.dst WHERE l.kind='spawned'").all(),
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
              // Pad payload to exact target byte size (accounting for `brot.js` injecting `directory`).
              payload.directory = repo;
              payload.pad = "";
              const tplLen = Buffer.byteLength(JSON.stringify(payload), "utf8");
              payload.pad = "x".repeat(Number(step.oversized_bytes) - tplLen);
              assert.equal(Buffer.byteLength(JSON.stringify(payload), "utf8"), Number(step.oversized_bytes));
            }
            await ctx.hooks["tool.execute.after"](payload);
            // Subagent first tool may also trigger startRoot (`session-created`) before `tool-after`.
            const expectedMin = 1;
            let rows = await waitEvents(db, beforeEv, expectedMin, label);
            if (!rows.some((r) => r.event === "tool-after")) {
              rows = await waitEvents(db, beforeEv, rows.length + 1, label);
            }
            const toolRow = rows.find((r) => r.event === "tool-after");
            assert.ok(toolRow, `${label}: missing tool-after event row in ${JSON.stringify(rows)}`);
            assert.equal(toolRow.outcome, wantOutcome, `${label}: tool-after outcome`);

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
            // Pre-stat BEFORE fixture_ops materializes the write (real brot.js C301 path!).
            await ctx.hooks["tool.execute.before"]({
              sessionID: sid,
              callID: callId,
              tool: "write",
              input: { path: p, content: "hi\n" },
            });
            if (step.fixture_ops) applyFixtureOps(root, step.fixture_ops, vars);
            const beforeObjs = queryObjects(db);
            const beforeEv = maxEventId(db);
            const beforeAction = queryDb(db, (d) =>
              Number(d.prepare("SELECT COALESCE(MAX(id), 0) AS m FROM action_log").get().m),
            );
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

test("M3/L2/NEW-M1/NEW-M2: write pre-stat absolute dir precedence, cross-dir disposal, UTF-8 mid-char cap, and eviction", async () => {
  const fsMod = await import("node:fs");
  const osMod = await import("node:os");
  const pathMod = await import("node:path");
  const p = await freshPlugin("m3-l2-hardening");
  const tmp = fsMod.mkdtempSync(pathMod.join(osMod.tmpdir(), "brot-oc-m3-"));
  const dirA = pathMod.join(tmp, "a");
  const dirB = pathMod.join(tmp, "b");
  fsMod.mkdirSync(dirA);
  fsMod.mkdirSync(dirB);
  // Target exists ONLY in dirB, NOT in dirA (ctx.location.directory).
  fsMod.writeFileSync(pathMod.join(dirB, "existing.txt"), "hi\n");

  const savedPostCompact = postCompactStdout;
  try {
    calls.length = 0;
    // NEW-L2: Prefix 1 ASCII byte before 4-byte emojis so 8192 cuts mid-character (1 + 2047*4 = 8189).
    const bigEmoji = "a" + "😀".repeat(3000);
    postCompactStdout = JSON.stringify({ context: bigEmoji }) + "\n";

    // Event stream includes a circular payload event, compaction for utf8-ses,
    // seeded context for evict-ses BEFORE session.deleted, and clearedFrom eviction.
    const circular = { type: "session.execution.succeeded", data: { sessionID: "c-bad" } };
    circular.self = circular;
    const ctx = fakeCtx(
      [
        circular,
        { type: "session.compaction.ended", data: { sessionID: "utf8-ses" } },
        { type: "session.compaction.ended", data: { sessionID: "evict-ses" } },
        { type: "session.deleted", data: { sessionID: "evict-ses" } },
        { type: "session.created", data: { sessionID: "clear-old", directory: dirA } },
        { type: "session.compaction.ended", data: { sessionID: "clear-old" } },
        { type: "session.created", data: { sessionID: "clear-new", directory: dirA } },
      ],
      { directory: dirA },
    );
    const dispose = await p.setup(ctx);
    await tick();

    // Stream survived the circular event and truncated mid-emoji cleanly on UTF-8 boundary.
    const ctxEvent = { sessionID: "utf8-ses", system: [] };
    ctx.hooks["session.context"](ctxEvent);
    assert.equal(ctxEvent.system.length, 1);
    const injected = ctxEvent.system[0].text;
    const byteLen = Buffer.byteLength(injected, "utf8");
    assert.ok(byteLen <= 8192, `pending context exceeded 8192 UTF-8 bytes (${byteLen})`);
    assert.equal(byteLen, 8189, `expected exact mid-char trim to 8189 bytes, got ${byteLen}`);
    assert.ok(!injected.includes("\uFFFD"), "UTF-8 truncation must not produce replacement chars");

    // NEW-L2: Seeded evict-ses had its pending context evicted by session.deleted.
    const evictedCtx = { sessionID: "evict-ses", system: [] };
    ctx.hooks["session.context"](evictedCtx);
    assert.equal(evictedCtx.system.length, 0, "session.deleted must evict pending context");

    // L2: Cleared predecessor (clear-old) had its pending context evicted when clear-new replaced it.
    const clearedOldCtx = { sessionID: "clear-old", system: [] };
    ctx.hooks["session.context"](clearedOldCtx);
    assert.equal(clearedOldCtx.system.length, 0, "clearedFrom must evict predecessor pending context");

    // NEW-M1 + M3: Relative e.location.directory is skipped in favor of absolute e.directory (dirB),
    // matching Rust `crates/core/src/hook/opencode.rs`.
    calls.length = 0;
    const writeEv = {
      sessionID: "dir-ses",
      callID: "call-1",
      tool: "write",
      location: { directory: "relative/not-absolute" },
      directory: dirB,
      input: { path: "existing.txt" },
    };
    await ctx.hooks["tool.execute.before"](writeEv);
    await ctx.hooks["tool.execute.after"](writeEv);
    const toolAfter = calls.find((c) => c.argv[3] === "tool-after");
    assert.ok(toolAfter, "expected tool-after call");
    assert.equal(toolAfter.payload.existedBefore, true);
    assert.equal(toolAfter.payload.directory, dirB);

    // NEW-M2: Cross-directory disposal — plugin initialized in dirA, dir-ses ran in dirB;
    // calling dispose() must send location-shutdown for dir-ses with directory=dirB and evict it.
    calls.length = 0;
    await dispose();
    const dirBShutdown = calls.find(
      (c) =>
        c.argv[3] === "location-shutdown" &&
        c.payload.directory === dirB &&
        c.payload.sessionID === "dir-ses",
    );
    assert.ok(
      dirBShutdown,
      `dispose() must flush cross-directory session dir-ses in dirB; got ${JSON.stringify(calls)}`,
    );
    // Calling dispose() again emits nothing for dir-ses because state was evicted.
    calls.length = 0;
    await dispose();
    assert.equal(
      calls.filter((c) => c.payload.sessionID === "dir-ses").length,
      0,
      "dispose() must evict flushed cross-directory session state",
    );
  } finally {
    postCompactStdout = savedPostCompact;
    fsMod.rmSync(tmp, { recursive: true, force: true });
  }
});

test("NEW-M2/L2: multi-instance disposal isolates ownership, avoids duplicate shutdowns, and drops late in-flight context", async () => {
  const fsMod = await import("node:fs");
  const osMod = await import("node:os");
  const pathMod = await import("node:path");
  const p = await freshPlugin("multi-instance-isolation");
  const tmp = fsMod.mkdtempSync(pathMod.join(osMod.tmpdir(), "brot-oc-multi-"));
  const dirA = pathMod.join(tmp, "a");
  const dirB = pathMod.join(tmp, "b");
  fsMod.mkdirSync(dirA);
  fsMod.mkdirSync(dirB);

  const savedSpawn = globalThis.Bun.spawn;
  try {
    // Instance A initialized in dirA starts sA in dirB; Instance B initialized in dirB starts sB in dirB.
    const ctxA = fakeCtx([], { directory: dirA });
    const ctxB = fakeCtx([], { directory: dirB });
    const disposeA = await p.setup(ctxA);
    const disposeB = await p.setup(ctxB);

    await ctxA.hooks["tool.execute.after"]({
      sessionID: "sA",
      tool: "shell",
      directory: dirB,
      input: { command: "echo a" },
    });
    await ctxB.hooks["tool.execute.after"]({
      sessionID: "sB",
      tool: "shell",
      directory: dirB,
      input: { command: "echo b" },
    });

    // Disposing Instance B must shut down ONLY sB, leaving Instance A's sA active.
    calls.length = 0;
    await disposeB();
    const bShutdowns = calls.filter((c) => c.argv[3] === "location-shutdown");
    assert.deepEqual(
      bShutdowns.map((c) => c.payload.sessionID),
      ["sB"],
      `disposeB must only shut down sB, got ${JSON.stringify(bShutdowns)}`,
    );

    // NEW-M2: With Instance A owning the sole live root `sA` in `dirB`, an
    // independent Instance B2 receiving `session.created` (`sB2`) in `dirB`
    // must NOT infer `clearedFrom: "sA"` or evict Instance A's root.
    calls.length = 0;
    const ctxB2 = fakeCtx(
      [{ type: "session.created", data: { sessionID: "sB2", directory: dirB } }],
      { directory: dirB },
    );
    const disposeB2 = await p.setup(ctxB2);
    await tick();
    const sB2Start = calls.find(
      (c) =>
        c.argv[3] === "session-created" &&
        (c.payload.sessionID === "sB2" || c.payload.data?.sessionID === "sB2"),
    );
    assert.ok(sB2Start, `expected session-created for sB2, got ${JSON.stringify(calls)}`);
    assert.equal(
      sB2Start.payload.clearedFrom,
      undefined,
      `independent instance B2 must not infer clearedFrom Instance A's sA: ${JSON.stringify(sB2Start.payload)}`,
    );

    // Disposing Instance A must still shut down ONLY sA (proving B2 did not evict sA).
    calls.length = 0;
    await disposeA();
    const aShutdowns = calls.filter((c) => c.argv[3] === "location-shutdown");
    assert.deepEqual(
      aShutdowns.map((c) => c.payload.sessionID),
      ["sA"],
      `disposeA must only shut down sA, got ${JSON.stringify(aShutdowns)}`,
    );
    await disposeB2();

    // L2: An in-flight async post-compact resolving AFTER dispose() must NOT re-queue pendingContext.
    let releaseSlow;
    const slowGate = new Promise((r) => {
      releaseSlow = r;
    });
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

    const ctxC = fakeCtx(
      [{ type: "session.compaction.ended", data: { sessionID: "late-ses" } }],
      { directory: dirA },
    );
    const disposeC = await p.setup(ctxC);
    await tick();
    // Dispose BEFORE slow post-compact finishes, then let it resolve.
    await disposeC();
    releaseSlow();
    await tick();
    const lateCtx = { sessionID: "late-ses", system: [] };
    ctxC.hooks["session.context"](lateCtx);
    assert.equal(
      lateCtx.system.length,
      0,
      "in-flight async reply after dispose() must not re-populate pendingContext",
    );

    // L2: Disposing an instance mid-`resolveForkInfo` must release its `startedRoots`
    // reservation so a subsequent instance can start that session, and the late
    // settling fork promise must not wipe out the new instance's live reservation.
    let releaseFork;
    const forkGate = new Promise((r) => {
      releaseFork = r;
    });
    const ctxD = fakeCtx([], {
      directory: dirA,
      sessionGet: async () => {
        await forkGate;
        return { parentID: "orig-parent", directory: dirA };
      },
    });
    const disposeD = await p.setup(ctxD);
    calls.length = 0;
    const forkPromise = ctxD.hooks["session.fork"]({ sessionID: "fork-mid", directory: dirA });
    await disposeD();

    const ctxE = fakeCtx([], { directory: dirA });
    const disposeE = await p.setup(ctxE);
    await ctxE.hooks["tool.execute.after"]({
      sessionID: "fork-mid",
      tool: "shell",
      directory: dirA,
      input: { command: "echo after-dispose" },
    });
    assert.ok(
      calls.some(
        (c) =>
          c.argv[3] === "session-created" &&
          (c.payload.sessionID === "fork-mid" || c.payload.data?.sessionID === "fork-mid"),
      ),
      "subsequent instance E must be able to start fork-mid after disposeD released pendingForks",
    );

    // Let Instance D's stale resolveForkInfo settle AFTER Instance E started fork-mid;
    // it must emit no session-forked and must not corrupt Instance E's reservation or ownership.
    releaseFork();
    await forkPromise;
    assert.equal(
      calls.filter((c) => c.argv[3] === "session-forked" && c.payload.sessionID === "fork-mid").length,
      0,
      "disposed instance D must not emit session-forked after late resolveForkInfo",
    );
    // A subsequent tool event on Instance E must NOT emit a duplicate session-created.
    calls.length = 0;
    await ctxE.hooks["tool.execute.after"]({
      sessionID: "fork-mid",
      tool: "shell",
      directory: dirA,
      input: { command: "echo second-tool-e" },
    });
    assert.equal(
      calls.filter((c) => c.argv[3] === "session-created").length,
      0,
      "late fork settlement on disposed D must not clear E's startedRoots reservation",
    );
    calls.length = 0;
    await disposeE();
    assert.deepEqual(
      calls.filter((c) => c.argv[3] === "location-shutdown").map((c) => c.payload.sessionID),
      ["fork-mid"],
      "Instance E must still cleanly own and shut down fork-mid",
    );

    // Reverse ordering (L2): Instance F begins resolving a fork for `fork-rev`,
    // Instance G claims `fork-rev` via `session.created` BEFORE F disposes,
    // then F disposes (and its stale fork resolves). G's `startedRoots` entry
    // must survive intact so G's next tool event does NOT emit a duplicate `session-created`.
    let releaseForkRev;
    const forkRevGate = new Promise((r) => {
      releaseForkRev = r;
    });
    const ctxF = fakeCtx([], {
      directory: dirA,
      sessionGet: async () => {
        await forkRevGate;
        return { parentID: "orig-rev", directory: dirA };
      },
    });
    const disposeF = await p.setup(ctxF);
    const forkRevPromise = ctxF.hooks["session.fork"]({ sessionID: "fork-rev", directory: dirA });

    const ctxG = fakeCtx(
      [{ type: "session.created", data: { sessionID: "fork-rev", directory: dirA } }],
      { directory: dirA },
    );
    const disposeG = await p.setup(ctxG);
    await tick();

    // F disposes while its fork is still pending and G owns `fork-rev`.
    await disposeF();
    releaseForkRev();
    await forkRevPromise;

    calls.length = 0;
    await ctxG.hooks["tool.execute.after"]({
      sessionID: "fork-rev",
      tool: "shell",
      directory: dirA,
      input: { command: "echo after-f-dispose" },
    });
    assert.equal(
      calls.filter((c) => c.argv[3] === "session-created").length,
      0,
      "disposing F must not clear G's startedRoots reservation or trigger a duplicate session-created",
    );
    await disposeG();

    // Delayed session.created after established root (L2): Instance H establishes
    // `delayed-root` via tool.execute.after, then Instance I receives a delayed
    // root `session.created` for `delayed-root`. Instance I must suppress the
    // duplicate `session-created` and must NOT steal ownership from Instance H.
    const ctxH = fakeCtx([], { directory: dirA });
    const disposeH = await p.setup(ctxH);
    calls.length = 0;
    await ctxH.hooks["tool.execute.after"]({
      sessionID: "delayed-root",
      tool: "shell",
      directory: dirA,
      input: { command: "echo established-h" },
    });
    assert.equal(
      calls.filter((c) => c.argv[3] === "session-created").length,
      1,
      "Instance H should emit session-created once on first tool",
    );

    calls.length = 0;
    const ctxI = fakeCtx(
      [{ type: "session.created", data: { sessionID: "delayed-root", directory: dirA } }],
      { directory: dirA },
    );
    const disposeI = await p.setup(ctxI);
    await tick();
    assert.equal(
      calls.filter((c) => c.argv[3] === "session-created").length,
      0,
      "delayed session.created on Instance I must not emit a duplicate start for established root",
    );
    await disposeI();
    assert.equal(
      calls.filter((c) => c.argv[3] === "location-shutdown").length,
      0,
      "disposing Instance I must not shut down Instance H's established root",
    );
    calls.length = 0;
    await disposeH();
    assert.deepEqual(
      calls.filter((c) => c.argv[3] === "location-shutdown").map((c) => c.payload.sessionID),
      ["delayed-root"],
      "Instance H must still own and cleanly shut down delayed-root",
    );

    // Post-disposal queued subscription event (L2): if an event subscription
    // delivers a `session.created` event AFTER `dispose()` (e.g., an already-buffered
    // chunk that ignores AbortSignal), the disposed instance must break out without
    // claiming ownership so a subsequent live instance can start the session normally.
    let releaseBufferedEv;
    const bufferedEvGate = new Promise((r) => {
      releaseBufferedEv = r;
    });
    const ctxJ = {
      hooks: {},
      location: { directory: dirA },
      event: {
        subscribe: () =>
          (async function* () {
            await bufferedEvGate;
            yield { type: "session.created", data: { sessionID: "post-dispose-root", directory: dirA } };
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
      "disposed instance J must ignore late buffered session.created events",
    );

    const ctxK = fakeCtx(
      [{ type: "session.created", data: { sessionID: "post-dispose-root", directory: dirA } }],
      { directory: dirA },
    );
    const disposeK = await p.setup(ctxK);
    await tick();
    assert.equal(
      calls.filter(
        (c) =>
          c.argv[3] === "session-created" &&
          (c.payload.sessionID === "post-dispose-root" ||
            c.payload.data?.sessionID === "post-dispose-root"),
      ).length,
      1,
      "live instance K must start post-dispose-root without being blocked by disposed instance J",
    );
    await disposeK();
  } finally {
    globalThis.Bun.spawn = savedSpawn;
    fsMod.rmSync(tmp, { recursive: true, force: true });
  }
});
