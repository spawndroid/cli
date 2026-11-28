import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { classify, firstErrorBlock, runPrBot } from "../src/pr-bot.mjs";

const crash = { kind: "crash", title: "The app crashed", summary: "IllegalStateException: boom", count: 1 };

test("classify: the device's fault decides crashed or not responding", () => {
  assert.equal(classify({ exitCode: 1, result: "failed" }, { fault: crash }, "smoke").status, "crashed");
  assert.equal(
    classify({ exitCode: 1, result: "failed" }, { fault: { ...crash, kind: "anr" } }, "smoke").status,
    "not_responding",
  );
  assert.equal(classify({ exitCode: 0, result: "passed" }, { fault: null }, "smoke").status, "passed");
  assert.equal(classify({ exitCode: 0, result: "passed" }, { fault: crash }, "command").status, "passed");
  assert.equal(classify({ exitCode: 1, result: "failed" }, { fault: null }, "command").status, "failed");
  assert.equal(classify({ exitCode: 1, result: "failed", closedOnItsOwn: true }, { fault: null }, "smoke").status, "crashed");
});

test("classify: anything that kept the run from happening could not run", () => {
  const infra = (errorCode) => classify({ exitCode: 2, result: "failed", errorCode }, null, "smoke");
  assert.equal(infra("PLAN_DEVICE_MINUTES_EXHAUSTED").status, "minutes_out");
  assert.equal(infra("device-minutes").status, "minutes_out");
  assert.equal(infra("INSTALL_NO_MATCHING_ABI").status, "install_failed");
  assert.equal(infra("AAB_CONVERSION_FAILED").status, "install_failed");
  assert.deepEqual(infra("free_pool_full"), { status: "could_not_run", reason: "No device was free.", fault: null });
  assert.equal(infra("PLAN_RUNNER_LIMIT").reason, "All of this workspace's devices are busy with other runs.");
  assert.equal(infra(null).reason, "The device could not be started.");
  assert.equal(infra("APP_LAUNCH_FAILED").reason, "The app could not be opened on the device.");
});

test("the first error is the crash block of the app's own process", () => {
  const lines = [
    "11-28 10:00:00.000  1000  1000 I ActivityManager: Start proc 4242:com.shop",
    "11-28 10:00:01.000  4242  4242 E AndroidRuntime: FATAL EXCEPTION: main",
    "11-28 10:00:01.000  4242  4242 E AndroidRuntime: Process: com.shop, PID: 4242",
    "11-28 10:00:01.000  777   777 I OtherApp: secret user data",
    "11-28 10:00:01.000  4242  4242 E AndroidRuntime: java.lang.IllegalStateException: boom",
  ];
  assert.deepEqual(firstErrorBlock(lines), [lines[1], lines[2], lines[4]]);
});

test("the first error block stops at 40 lines", () => {
  const head = "11-28 10:00:01.000  4242  4242 E AndroidRuntime: FATAL EXCEPTION: main";
  const tail = Array.from({ length: 100 }, (_, i) => `11-28 10:00:01.000  4242  4242 E AndroidRuntime: \tat a.b(${i})`);
  assert.equal(firstErrorBlock([head, ...tail]).length, 40);
});

test("no crash in the log means no block", () => {
  assert.equal(firstErrorBlock(["11-28 10:00:00.000  1  1 I Foo: hi"]), null);
  assert.equal(firstErrorBlock(null), null);
});

function prEvent(headRepo = "acme/shop") {
  const dir = mkdtempSync(join(tmpdir(), "spawndroid-bot-"));
  const path = join(dir, "event.json");
  writeFileSync(
    path,
    JSON.stringify({
      pull_request: { number: 7, head: { sha: "b".repeat(40), repo: { full_name: headRepo } } },
      repository: { full_name: "acme/shop", private: true },
    }),
  );
  return { GITHUB_EVENT_PATH: path, GITHUB_REPOSITORY: "acme/shop", GITHUB_EVENT_NAME: "pull_request" };
}

function harness({ env, apiKey = "k", outcome = { exitCode: 0, result: "passed", sessionId: "sess_1", runUrl: "https://c/dashboard/runs/sess_1", closed: { videoStored: true } }, ended = { fault: null, durationSeconds: 41, minutesUsed: 1, previewUrl: null } } = {}) {
  const sections = [];
  const summaries = [];
  const notices = [];
  let ran = 0;
  return {
    sections,
    summaries,
    notices,
    ran: () => ran,
    go: () =>
      runPrBot({
        spec: { app: "build/app-debug.apk", profile: null, smoke: 30, command: [] },
        specDir: "/repo",
        env: { ...env, SPAWNDROID_GITHUB_TOKEN: "gh" },
        apiKey,
        baseUrl: "https://c",
        api: {
          getSession: async () => ended,
          getLogcat: async () => [],
        },
        executeRunImpl: async () => {
          ran += 1;
          return outcome;
        },
        upsert: async ({ section }) => {
          sections.push(section);
        },
        writeSummary: async (text) => summaries.push(text),
        notice: (line) => notices.push(line),
        log: () => {},
      }),
  };
}

test("a pull request gets Running, then the verdict, in its one section", async () => {
  const h = harness({ env: prEvent() });
  const out = await h.go();
  assert.equal(out.status, "passed");
  assert.equal(out.exitCode, 0);
  assert.equal(h.sections.length, 2);
  assert.match(h.sections[0].body, /Running/);
  assert.match(h.sections[1].body, /Passed/);
  assert.equal(h.sections[0].key, h.sections[1].key);
  assert.equal(h.sections[1].commit, "b".repeat(40));
  assert.match(h.summaries.join(""), /Passed/);
});

test("a fork with no key gets a clear note and a green job, and nothing runs", async () => {
  const h = harness({ env: prEvent("someone/shop"), apiKey: "" });
  const out = await h.go();
  assert.equal(out.status, "fork");
  assert.equal(out.exitCode, 0);
  assert.equal(h.ran(), 0);
  assert.equal(h.sections.length, 0, "a fork's token cannot comment");
  assert.match(h.summaries.join(""), /comes from a fork/);
  assert.match(h.notices.join(""), /fork/);
});

test("a missing key on the repository's own pull request says how to add it", async () => {
  const h = harness({ env: prEvent(), apiKey: "" });
  const out = await h.go();
  assert.equal(out.status, "no_key");
  assert.equal(h.ran(), 0);
  assert.match(h.sections[0].body, /SPAWNDROID_API_KEY/);
});

test("a push writes the job summary and no comment", async () => {
  const h = harness({ env: { GITHUB_REPOSITORY: "acme/shop", GITHUB_EVENT_NAME: "push", GITHUB_SHA: "c".repeat(40) } });
  const out = await h.go();
  assert.equal(out.status, "passed");
  assert.equal(h.sections.length, 0);
  assert.match(h.summaries.join(""), /Passed/);
});

test("a comment that cannot be posted is a warning, never a failed job", async () => {
  const h = harness({ env: prEvent() });
  const out = await runPrBot({
    spec: { app: "a.apk", profile: null, smoke: 30, command: [] },
    specDir: "/repo",
    env: { ...prEvent(), SPAWNDROID_GITHUB_TOKEN: "gh" },
    apiKey: "k",
    baseUrl: "https://c",
    api: { getSession: async () => ({ fault: null }), getLogcat: async () => [] },
    executeRunImpl: async () => ({ exitCode: 0, result: "passed", sessionId: "s" }),
    upsert: async () => {
      throw new Error("add `permissions: pull-requests: write`");
    },
    writeSummary: async () => {},
    notice: (line) => h.notices.push(line),
    log: () => {},
  });
  assert.equal(out.exitCode, 0);
  assert.match(h.notices.join(""), /^::warning::.*pull-requests: write/);
});

test("used-up minutes link to the upgrade", async () => {
  const h = harness({
    env: prEvent(),
    outcome: { exitCode: 2, result: "failed", sessionId: null, errorCode: "PLAN_DEVICE_MINUTES_EXHAUSTED", workspace: { planLabel: "Hobby" } },
  });
  const out = await h.go();
  assert.equal(out.status, "minutes_out");
  assert.match(h.sections.at(-1).body, /\[Upgrade\]\(https:\/\/c\/dashboard\/settings\/plans\)/);
  assert.match(h.sections.at(-1).body, /on Hobby/);
});

test("a crash carries the first error block", async () => {
  const h = harness({
    env: prEvent(),
    outcome: { exitCode: 1, result: "failed", sessionId: "sess_1", runUrl: "https://c/r" },
    ended: { fault: crash, durationSeconds: 12, minutesUsed: 1 },
  });
  const out = await runPrBot({
    spec: { app: "a.apk", profile: null, smoke: 30, command: [] },
    specDir: "/repo",
    env: { ...prEvent(), SPAWNDROID_GITHUB_TOKEN: "gh" },
    apiKey: "k",
    baseUrl: "https://c",
    api: {
      getSession: async () => ({ fault: crash }),
      getLogcat: async () => ["11-28 10:00:01.000  4242  4242 E AndroidRuntime: FATAL EXCEPTION: main"],
    },
    executeRunImpl: async () => ({ exitCode: 1, result: "failed", sessionId: "sess_1" }),
    upsert: async ({ section }) => h.sections.push(section),
    writeSummary: async () => {},
    notice: () => {},
    log: () => {},
  });
  assert.equal(out.status, "crashed");
  assert.match(h.sections.at(-1).body, /First error in the log[\s\S]*FATAL EXCEPTION/);
});
