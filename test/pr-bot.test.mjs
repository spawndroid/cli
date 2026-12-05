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

import { matrixKey, matrixLabel } from "../src/pr-bot.mjs";

test("a bare number or flag in the matrix is named, a word is not", () => {
  const leg = '{"leg":"crash","apk":"faultlab-crash.apk","dup":"2"}';
  assert.equal(matrixLabel(leg), "crash · faultlab-crash.apk · dup 2");
  assert.equal(matrixLabel('{"variant":"anr","minify":true}'), "anr · minify true");
  assert.equal(matrixLabel('{"os":"android-14"}'), "android-14");
});

test("the section key keeps the raw values, so 0.3.0 comments are updated in place", () => {
  assert.equal(matrixKey('{"leg":"crash","apk":"faultlab-crash.apk","dup":"2"}'), "crash · faultlab-crash.apk · 2");
  assert.equal(matrixKey("null"), null);
});

test("the matrix leg names the section, outside a matrix nothing does", () => {
  assert.equal(matrixLabel('{"variant":"anr"}'), "anr");
  assert.equal(matrixLabel('{"api":34,"form":"tablet"}'), "api 34 · tablet");
  assert.equal(matrixLabel("null"), null);
  assert.equal(matrixLabel(""), null);
  assert.equal(matrixLabel(undefined), null);
  assert.equal(matrixLabel('{"include":[{"a":1}]}'), null, "nested values are not a name");
});

test("a wrong-architecture APK is Failed; an install the host broke could not run", () => {
  const infra = { exitCode: 2, result: "failed", errorCode: "INSTALL_NO_MATCHING_ABI", sessionId: "s" };
  assert.deepEqual(
    classify(infra, { errorResponsible: "user", errorTitle: "Install failed: no arm64 libraries" }, "smoke"),
    { status: "install_failed", reason: null, fault: null, errorTitle: "Install failed: no arm64 libraries" },
  );
  const host = classify({ ...infra, errorCode: "INSTALL_HOST_ERROR" }, { errorResponsible: "platform" }, "smoke");
  assert.equal(host.status, "could_not_run");
  assert.equal(host.reason, "The device could not install the build.");
});

function botWith({ env, api = {}, outcome, legEnv = {} }) {
  const sections = [];
  const specs = [];
  return {
    sections,
    specs,
    go: () =>
      runPrBot({
        spec: { app: "app.apk", profile: null, smoke: 30, command: [] },
        specDir: "/repo",
        env: { ...env, SPAWNDROID_GITHUB_TOKEN: "gh", GITHUB_JOB: "device", ...legEnv },
        apiKey: "k",
        baseUrl: "https://c",
        api: { getSession: async () => ({ fault: null }), getLogcat: async () => [], ...api },
        executeRunImpl: async ({ spec }) => {
          specs.push(spec);
          return outcome ?? { exitCode: 0, result: "passed", sessionId: "s", runUrl: "https://c/dashboard/runs/s", closed: { screenshotUrl: "https://c/api/run-screens/a/b" } };
        },
        upsert: async ({ section }) => sections.push(section),
        writeSummary: async () => {},
        notice: () => {},
        log: () => {},
      }),
  };
}

test("matrix legs that share a file name get their own sections", async () => {
  const keys = [];
  for (const variant of ["crash", "anr", "x86only"]) {
    const bot = botWith({ env: prEvent(), legEnv: { SPAWNDROID_MATRIX: JSON.stringify({ variant }) } });
    await bot.go();
    keys.push(bot.sections.at(-1).key);
    assert.match(bot.sections.at(-1).body, new RegExp(`· ${variant} · app\\.apk ·`));
  }
  assert.deepEqual(keys, ["device|crash|app.apk", "device|anr|app.apk", "device|x86only|app.apk"]);
});

test("an explicit label wins over the matrix leg", async () => {
  const bot = botWith({ env: prEvent(), legEnv: { SPAWNDROID_LABEL: "Phone, API 34", SPAWNDROID_MATRIX: '{"variant":"anr"}' } });
  await bot.go();
  assert.equal(bot.sections.at(-1).key, "device|Phone-API-34|app.apk");
});

test("the recording link is public, and the final screen is asked for and shown", async () => {
  const asked = [];
  const bot = botWith({
    env: prEvent(),
    api: { createPublicLink: async (id, priv) => (asked.push([id, priv]), "https://c/r/run_x") },
  });
  await bot.go();
  assert.deepEqual(asked, [["s", true]], "the repo's privacy goes with it");
  assert.equal(bot.specs[0].captureScreen, true);
  const body = bot.sections.at(-1).body;
  assert.match(body, /\[Watch the recording\]\(https:\/\/c\/r\/run_x\)/);
  assert.match(body, /<img src="https:\/\/c\/api\/run-screens\/a\/b"/);
});

test("a refused public link falls back to the run page", async () => {
  const bot = botWith({ env: prEvent(), api: { createPublicLink: async () => null } });
  await bot.go();
  assert.match(bot.sections.at(-1).body, /\[Open the run\]\(https:\/\/c\/dashboard\/runs\/s\)/);
});

test("the duplicate leg reads as its own run and keeps its 0.3.0 section", async () => {
  const bot = botWith({
    env: prEvent(),
    legEnv: { SPAWNDROID_MATRIX: '{"leg":"crash","apk":"faultlab-crash.apk","dup":"2"}' },
  });
  await bot.go();
  const section = bot.sections.at(-1);
  assert.equal(section.key, "device|crash-faultlab-crash.apk-2|app.apk", "the key 0.3.0 wrote");
  assert.match(section.body, /· crash · faultlab-crash\.apk · dup 2 · app\.apk ·/);
});

test("classify: a cancelled run is cancelled, never a failure", () => {
  const out = classify({ exitCode: 143, result: "cancelled", sessionId: "s" }, { fault: null }, "command");
  assert.equal(out.status, "cancelled");
});

test("a cancelled run's comment says it was stopped", async () => {
  const h = harness({
    env: prEvent(),
    outcome: { exitCode: 130, result: "cancelled", sessionId: "sess_1", runUrl: "https://c/dashboard/runs/sess_1" },
  });
  const out = await h.go();
  assert.equal(out.exitCode, 130);
  assert.match(h.sections.at(-1).body, /Cancelled/);
  assert.doesNotMatch(h.sections.at(-1).body, /Failed/);
});
