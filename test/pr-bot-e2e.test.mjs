import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

/**
 * The whole PR bot through the real binary: one fake server plays the
 * console, the device's WebDriver endpoint and GitHub's comments API.
 */
async function fakeWorld({ crashAfterPolls = null, hangs = false } = {}) {
  const state = { comments: [], ended: null, polls: 0, crashed: false, tapped: false, endBody: null };
  const server = createServer(async (req, res) => {
    const url = new URL(req.url, "http://x");
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const raw = Buffer.concat(chunks).toString("utf8");
    const body = raw && req.headers["content-type"]?.includes("json") ? JSON.parse(raw) : null;
    const send = (status, value) => {
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end(value == null ? "" : JSON.stringify(value));
    };
    const root = `http://127.0.0.1:${server.address().port}`;
    const p = url.pathname;
    const fault =
      hangs && state.tapped
        ? { kind: "anr", title: "The app stopped responding", summary: "The app stopped responding to touch for 5 seconds", exception: "Input dispatching timed out", frame: null, count: 1 }
        : { kind: "crash", title: "The app crashed", summary: "IllegalStateException: boom", exception: "java.lang.IllegalStateException: boom", frame: "com.shop.Main.onCreate(Main.kt:9)", count: 1 };
    const faulted = state.crashed || (hangs && state.tapped);
    // Console
    if (p === "/api/v1/whoami") return send(200, { workspace: { name: "Acme", slug: "acme" }, planLabel: "Hobby" });
    if (p === "/api/apps/presign") return send(200, { url: `${root}/put`, key: "k1" });
    if (p === "/put") return send(200, {});
    if (p === "/api/apps") return send(201, { app: { slug: "shop", package: "com.shop" }, build: { versionCode: 3 } });
    if (p === "/api/v1/sessions" && req.method === "POST") return send(201, { sessionId: "sess_1", state: "creating", app: { package: "com.shop" } });
    if (p === "/api/v1/sessions/sess_1" && req.method === "GET") {
      if (state.ended) return send(200, { state: "stopped", result: state.ended, fault: faulted ? fault : null, durationSeconds: 19, minutesUsed: 1, previewUrl: null });
      return send(200, { state: "ready", webdriverUrl: `${root}/wd/hub`, device: { serial: "emulator-5554" }, package: "com.shop", fault: faulted ? fault : null });
    }
    if (p === "/api/v1/sessions/sess_1" && req.method === "DELETE") {
      state.ended = body.result;
      state.endBody = body;
      return send(200, { ok: true, result: body.result, logcatStored: true, videoStored: true, screenshotUrl: `https://console.example/api/run-screens/r/s` });
    }
    if (p === "/api/v1/sessions/sess_1/public-link" && req.method === "POST") {
      return send(201, { url: "https://console.example/r/run_public", expiresAt: "2026-12-28T00:00:00.000Z" });
    }
    if (p === "/api/v1/sessions/sess_1/logcat") return send(200, { lines: ["11-28 10:00:01.000  42  42 E AndroidRuntime: FATAL EXCEPTION: main"] });
    // WebDriver
    if (p === "/wd/hub/session" && req.method === "POST") return send(200, { value: { sessionId: "wd1" } });
    if (p === "/wd/hub/session/wd1/execute/sync") {
      state.polls += 1;
      if (crashAfterPolls && state.polls >= crashAfterPolls) state.crashed = true;
      return send(200, { value: state.crashed ? 1 : 4 });
    }
    if (p === "/wd/hub/session/wd1/appium/settings") return send(200, { value: null });
    if (p === "/wd/hub/session/wd1/window/rect") return send(200, { value: { width: 1080, height: 2400 } });
    if (p === "/wd/hub/session/wd1/actions") {
      state.tapped = true;
      return send(200, { value: null });
    }
    if (p === "/wd/hub/session/wd1") return send(200, { value: null });
    // GitHub
    if (p === "/repos/acme/shop/issues/7/comments" && req.method === "GET") return send(200, state.comments);
    if (p === "/repos/acme/shop/issues/7/comments" && req.method === "POST") {
      const c = { id: state.comments.length + 1, body: body.body };
      state.comments.push(c);
      return send(201, c);
    }
    const one = /^\/repos\/acme\/shop\/issues\/comments\/(\d+)$/.exec(p);
    if (one) {
      const c = state.comments.find((x) => x.id === Number(one[1]));
      if (req.method === "PATCH") c.body = body.body;
      return send(200, c);
    }
    send(404, { code: "NOT_FOUND" });
  });
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  return { state, root: `http://127.0.0.1:${server.address().port}`, close: () => server.close() };
}

function runCli(root, args) {
  const dir = mkdtempSync(join(tmpdir(), "spawndroid-e2e-"));
  writeFileSync(join(dir, "app-debug.apk"), "apk");
  writeFileSync(
    join(dir, "event.json"),
    JSON.stringify({
      pull_request: { number: 7, head: { sha: "d".repeat(40), repo: { full_name: "acme/shop" } } },
      repository: { full_name: "acme/shop", private: true },
    }),
  );
  writeFileSync(join(dir, "summary.md"), "");
  writeFileSync(join(dir, "out.txt"), "");
  const child = spawn(process.execPath, [new URL("../src/spawndroid.mjs", import.meta.url).pathname, "run", "app-debug.apk", ...args], {
    cwd: dir,
    env: {
      PATH: process.env.PATH,
      SPAWNDROID_API_KEY: "spawn_test",
      SPAWNDROID_URL: root,
      SPAWNDROID_GITHUB_TOKEN: "gh",
      GITHUB_API_URL: root,
      GITHUB_REPOSITORY: "acme/shop",
      GITHUB_EVENT_NAME: "pull_request",
      GITHUB_EVENT_PATH: join(dir, "event.json"),
      GITHUB_STEP_SUMMARY: join(dir, "summary.md"),
      GITHUB_OUTPUT: join(dir, "out.txt"),
    },
  });
  let stderr = "";
  child.stderr.on("data", (d) => (stderr += d));
  return new Promise((done) =>
    child.on("close", (code) =>
      done({ code, stderr, outputs: readFileSync(join(dir, "out.txt"), "utf8"), summary: readFileSync(join(dir, "summary.md"), "utf8") }),
    ),
  );
}

test("a healthy build: one comment that says Passed", { timeout: 60_000 }, async () => {
  const world = await fakeWorld();
  try {
    const out = await runCli(world.root, ["--comment", "--smoke", "10"]);
    assert.equal(out.code, 0, out.stderr);
    assert.match(out.outputs, /status=passed/);
    assert.equal(world.state.comments.length, 1);
    assert.match(world.state.comments[0].body, /✅ Passed/);
    assert.match(world.state.comments[0].body, /stayed running for 10 seconds/);
    assert.match(world.state.comments[0].body, /0:19 run · 1 device minute used/);
    assert.match(world.state.comments[0].body, /\[Watch the recording\]\(https:\/\/console\.example\/r\/run_public\)/);
    assert.match(world.state.comments[0].body, /<img src="https:\/\/console\.example\/api\/run-screens\/r\/s"/);
    assert.equal(world.state.endBody.captureScreen, true);
    assert.match(out.summary, /✅ Passed/);
  } finally {
    world.close();
  }
});

test("a build that crashes: the same comment says Crashed with the first error", { timeout: 60_000 }, async () => {
  const world = await fakeWorld({ crashAfterPolls: 2 });
  try {
    const out = await runCli(world.root, ["--comment", "--smoke", "10"]);
    assert.equal(out.code, 1, out.stderr);
    assert.match(out.outputs, /status=crashed/);
    assert.equal(world.state.comments.length, 1);
    const body = world.state.comments[0].body;
    assert.match(body, /❌ Crashed/);
    assert.match(body, /The app crashed: `IllegalStateException: boom`/);
    assert.match(body, /First error in the log[\s\S]*FATAL EXCEPTION/);
    assert.equal(world.state.ended, "failed");
  } finally {
    world.close();
  }
});

test("a build whose main thread hangs: the taps make it Not responding", { timeout: 90_000 }, async () => {
  const world = await fakeWorld({ hangs: true });
  try {
    const out = await runCli(world.root, ["--comment", "--smoke", "10"]);
    assert.equal(out.code, 1, out.stderr);
    assert.match(out.outputs, /status=not-responding/);
    assert.ok(world.state.tapped, "the smoke test tapped");
    assert.match(world.state.comments[0].body, /❌ Not responding/);
    assert.match(world.state.comments[0].body, /The app stopped responding to touch for 5 seconds\./);
  } finally {
    world.close();
  }
});
