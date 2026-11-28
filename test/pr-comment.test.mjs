import assert from "node:assert/strict";
import { test } from "node:test";

import {
  COMMENT_MARKER,
  mergeSection,
  renderSection,
  sectionKey,
  sectionsOf,
} from "../src/pr-comment.mjs";

const base = {
  key: "app-debug.apk",
  label: "app-debug.apk",
  device: null,
  commit: "abc1234def5678",
  smokeSeconds: 30,
  mode: "smoke",
  runUrl: "https://app.spawndroid.io/dashboard/runs/sess_1",
  publicUrl: "https://app.spawndroid.io/r/run_abc",
  videoStored: true,
  durationSeconds: 41,
  minutesUsed: 1,
  previewUrl: "https://app.spawndroid.io/p/shr_abc",
  repoIsPrivate: true,
  fault: null,
  logcat: null,
  reason: null,
  upgradeUrl: "https://app.spawndroid.io/dashboard/settings/plans",
  planLabel: "Hobby",
};

const crash = {
  kind: "crash",
  title: "The app crashed",
  summary: "IllegalStateException: cart is null",
  exception: "java.lang.IllegalStateException: cart is null",
  frame: "com.shop.CartActivity.onCreate(CartActivity.kt:42)",
  count: 1,
};

/** Every state the comment can show, so the copy rules run over all of them. */
const ALL = [
  { ...base, status: "running" },
  { ...base, status: "passed" },
  { ...base, status: "passed", mode: "command", fault: crash },
  { ...base, status: "crashed", fault: crash, logcat: ["E/AndroidRuntime: FATAL EXCEPTION: main"] },
  { ...base, status: "crashed", closedOnItsOwn: true },
  {
    ...base,
    status: "not_responding",
    fault: { ...crash, kind: "anr", title: "The app stopped responding", summary: "The app stopped responding to touch for 5 seconds", exception: "Input dispatching timed out", frame: null },
  },
  { ...base, status: "failed", mode: "command" },
  { ...base, status: "could_not_run", reason: "No device was free." },
  { ...base, status: "install_failed" },
  { ...base, status: "minutes_out" },
  { ...base, status: "no_key" },
];

test("a crash says what happened in one plain sentence, with the frame", () => {
  const out = renderSection({ ...base, status: "crashed", fault: crash });
  assert.match(out, /\*\*❌ Crashed\*\*/);
  assert.match(out, /The app crashed: `IllegalStateException: cart is null`/);
  assert.match(out, /at `com\.shop\.CartActivity\.onCreate\(CartActivity\.kt:42\)`/);
  assert.match(out, /`abc1234`/);
});

test("an ANR is 'Not responding', in the system's reason as a sentence", () => {
  const out = renderSection(ALL[5]);
  assert.match(out, /\*\*❌ Not responding\*\*/);
  assert.match(out, /The app stopped responding to touch for 5 seconds\./);
});

test("a pass says what the smoke test proved", () => {
  const out = renderSection({ ...base, status: "passed" });
  assert.match(out, /\*\*✅ Passed\*\*/);
  assert.match(out, /The app opened and stayed running for 30 seconds\./);
});

test("a passing suite that crashed on the way says so, and stays a pass", () => {
  const out = renderSection(ALL[2]);
  assert.match(out, /\*\*✅ Passed\*\*/);
  assert.match(out, /The app crashed once during the run: `IllegalStateException: cart is null`/);
});

test("an app that died with no crash in the log closed on its own", () => {
  assert.match(renderSection(ALL[4]), /The app closed on its own\./);
});

test("the live link, the recording, run time and minutes", () => {
  const out = renderSection({ ...base, status: "passed" });
  assert.match(out, /\[▶ Try it live\]\(https:\/\/app\.spawndroid\.io\/p\/shr_abc\)/);
  assert.match(out, /no account needed/);
  assert.match(out, /\[Watch the recording\]\(https:\/\/app\.spawndroid\.io\/r\/run_abc\)/);
  assert.match(out, /0:41 run · 1 device minute used/);
});

test("no live link: a private repo is told how to get one, a public repo that it is off", () => {
  const priv = renderSection({ ...base, status: "passed", previewUrl: null });
  assert.match(priv, /Connect the Spawndroid GitHub App to add a live link\./);
  const pub = renderSection({ ...base, status: "passed", previewUrl: null, repoIsPrivate: false });
  assert.match(pub, /Live preview is off for this repository\./);
  assert.doesNotMatch(pub, /Try it live/);
});

test("with no public link the run page is linked, which needs an account", () => {
  const out = renderSection({ ...base, status: "passed", publicUrl: null });
  assert.match(out, /\[Open the run\]/);
  assert.doesNotMatch(out, /Watch the recording/);
});

test("the first error sits folded, and cannot break out of its block", () => {
  const out = renderSection({ ...base, status: "crashed", fault: crash, logcat: ["boom ``` <script>"] });
  assert.match(out, /<details><summary>First error in the log<\/summary>/);
  const block = out.slice(out.indexOf("```"));
  assert.equal(block.match(/```/g).length, 2, "only the fence itself");
});

test("Could not run keeps out of pass and fail, and offers no live link", () => {
  const out = renderSection(ALL[7]);
  assert.match(out, /\*\*⚪ Could not run\*\*/);
  assert.match(out, /No device was free\. This doesn't count as a pass or a fail\. Rerun the job\./);
  assert.doesNotMatch(out, /Try it live/);
});

test("an install failure names the two usual causes", () => {
  assert.match(
    renderSection(ALL[8]),
    /The build failed to install\. Check minSdk and that it includes arm64 libraries\./,
  );
});

test("used-up minutes link to the upgrade, with no error stack", () => {
  const out = renderSection(ALL[9]);
  assert.match(out, /This month's device minutes on Hobby are used up\./);
  assert.match(out, /\[Upgrade\]\(https:\/\/app\.spawndroid\.io\/dashboard\/settings\/plans\)/);
  assert.doesNotMatch(out, /PLAN_|Error|stack/);
});

test("the app's own text cannot mention people or inject markup", () => {
  const out = renderSection({
    ...base,
    status: "crashed",
    fault: { ...crash, summary: "Boom @octocat `x` <img src=x>" },
  });
  assert.doesNotMatch(out, /<img/);
  // Inside one code span, where GitHub neither mentions nor renders.
  assert.match(out, /`Boom @octocat x ‹img src=x›`/);
});

test("copy rules: no dashes, no internal words, ids or API paths", () => {
  for (const outcome of ALL) {
    const out = renderSection(outcome);
    // Link targets are not read; the words around them are.
    const visible = out.replace(/\]\([^)]*\)/g, "]");
    assert.doesNotMatch(out, /[–—]/, `${outcome.status} uses a dash`);
    assert.doesNotMatch(visible, /redroid|fingerprint|sess_|\/api\//i, `${outcome.status} leaks internals`);
  }
});

test("one comment, one section per build and device", () => {
  const a = renderSection({ ...base, key: "shop|pixel", status: "passed" });
  const b = renderSection({ ...base, key: "shop|tablet", status: "crashed", fault: crash });
  const first = mergeSection(null, { key: "shop|pixel", commit: base.commit, body: a });
  assert.ok(first.startsWith(COMMENT_MARKER));
  const both = mergeSection(first, { key: "shop|tablet", commit: base.commit, body: b });
  assert.match(both, /Passed[\s\S]*Crashed/);
  // A rerun replaces its own section and leaves the other alone.
  const rerun = mergeSection(both, {
    key: "shop|pixel",
    commit: base.commit,
    body: renderSection({ ...base, key: "shop|pixel", status: "running" }),
  });
  assert.match(rerun, /Running[\s\S]*Crashed/);
  assert.doesNotMatch(rerun, /Passed/);
  assert.equal(rerun.split(COMMENT_MARKER).length, 2);
});

test("a new push folds the older commit into Earlier pushes", () => {
  const old = mergeSection(null, {
    key: "shop|tablet",
    commit: "1111111aaaa",
    body: renderSection({ ...base, commit: "1111111aaaa", status: "crashed", fault: crash }),
  });
  const next = mergeSection(old, {
    key: "shop|pixel",
    commit: "2222222bbbb",
    body: renderSection({ ...base, commit: "2222222bbbb", status: "running" }),
  });
  const [current, earlier] = next.split("<details><summary>Earlier pushes</summary>");
  assert.match(current, /Running/);
  assert.doesNotMatch(current, /Crashed/);
  assert.match(earlier, /^- \*\*❌ Crashed\*\*.*`1111111` · \[Watch the recording\]\(https:\/\/app\.spawndroid\.io\/r\/run_abc\)$/m);
  assert.equal(sectionsOf(next).length, 1, "history lines are not sections");
});

test("Earlier pushes keeps the newest 10", () => {
  let body = null;
  for (let i = 0; i < 14; i++) {
    const commit = `${String(i).padStart(7, "0")}x`;
    body = mergeSection(body, { key: "k", commit, body: renderSection({ ...base, commit, status: "passed" }) });
  }
  const lines = body.split("\n").filter((l) => l.startsWith("- "));
  assert.equal(lines.length, 10);
  assert.match(lines[0], /`0000012`/, "newest first");
});

test("three jobs with the same file name keep three sections", () => {
  let body = null;
  for (const leg of ["crash", "anr", "x86only"]) {
    const key = sectionKey(leg, "app.apk", null);
    body = mergeSection(body, {
      key,
      commit: base.commit,
      body: renderSection({ ...base, key, label: leg, build: "app.apk", status: "passed" }),
    });
  }
  assert.deepEqual(
    sectionsOf(body).map((s) => s.key),
    ["crash|app.apk", "anr|app.apk", "x86only|app.apk"],
  );
  assert.match(body, /\*\*✅ Passed\*\* · anr · app\.apk · `abc1234`/);
});

test("the final screen is shown, and only from a signed https URL", () => {
  const shot = "https://app.spawndroid.io/api/run-screens/abc/def";
  assert.match(
    renderSection({ ...base, status: "passed", screenshotUrl: shot }),
    new RegExp(`<img src="${shot}" alt="The screen the run ended on" width="240">`),
  );
  for (const bad of ['https://x/"onerror="y', "javascript:alert(1)", "http://plain"]) {
    assert.doesNotMatch(renderSection({ ...base, status: "passed", screenshotUrl: bad }), /<img/);
  }
});

test("a wrong-architecture build is Failed, in the console's words", () => {
  const out = renderSection({ ...base, status: "install_failed", errorTitle: "Install failed: no arm64 libraries" });
  assert.match(out, /\*\*❌ Failed\*\*/);
  assert.match(out, /Install failed: no arm64 libraries\./);
  assert.doesNotMatch(out, /Could not run/);
});

test("merging is stable: the same section twice changes nothing", () => {
  const body = renderSection({ ...base, status: "passed" });
  const once = mergeSection(null, { key: "k", commit: base.commit, body });
  assert.equal(mergeSection(once, { key: "k", commit: base.commit, body }), once);
});

test("section keys are safe inside an HTML comment", () => {
  assert.equal(sectionKey("My App --> x", "android-14-phone"), "My-App-x|android-14-phone");
  assert.equal(sectionKey("app-debug.apk", null), "app-debug.apk");
  assert.equal(sectionKey("", "app.apk", undefined), "app.apk");
});
