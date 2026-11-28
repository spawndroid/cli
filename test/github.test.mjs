import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { pullRequestContext, upsertSection } from "../src/github.mjs";
import { COMMENT_MARKER, sectionsOf } from "../src/pr-comment.mjs";

function eventFile(event) {
  const dir = mkdtempSync(join(tmpdir(), "spawndroid-gh-"));
  const path = join(dir, "event.json");
  writeFileSync(path, JSON.stringify(event));
  return path;
}

const pull = (headRepo, extra = {}) => ({
  pull_request: {
    number: 7,
    head: { sha: "a".repeat(40), repo: { full_name: headRepo } },
    base: { repo: { full_name: "acme/shop", private: true } },
    ...extra,
  },
  repository: { full_name: "acme/shop", private: true },
});

test("a pull request from the same repository", () => {
  const ctx = pullRequestContext({
    GITHUB_EVENT_NAME: "pull_request",
    GITHUB_REPOSITORY: "acme/shop",
    GITHUB_EVENT_PATH: eventFile(pull("acme/shop")),
  });
  assert.deepEqual(ctx, {
    repository: "acme/shop",
    number: 7,
    headSha: "a".repeat(40),
    isFork: false,
    isPrivate: true,
  });
});

test("a pull request from a fork is marked as one", () => {
  const ctx = pullRequestContext({
    GITHUB_EVENT_NAME: "pull_request",
    GITHUB_REPOSITORY: "acme/shop",
    GITHUB_EVENT_PATH: eventFile(pull("someone/shop")),
  });
  assert.equal(ctx.isFork, true);
});

test("a push is not a pull request", () => {
  const ctx = pullRequestContext({
    GITHUB_EVENT_NAME: "push",
    GITHUB_REPOSITORY: "acme/shop",
    GITHUB_EVENT_PATH: eventFile({ ref: "refs/heads/main" }),
  });
  assert.equal(ctx, null);
});

/** An in-memory issue-comments API with just the calls the bot makes. */
function fakeGitHub({ comments = [], beforeWrite = null } = {}) {
  const state = { comments: [...comments], nextId: 100, calls: [] };
  const fetchImpl = async (url, init = {}) => {
    const method = init.method ?? "GET";
    const path = new URL(url).pathname;
    state.calls.push(`${method} ${path}`);
    const json = (status, body) =>
      new Response(body == null ? null : JSON.stringify(body), { status });
    if (method === "GET" && /\/issues\/7\/comments$/.test(path)) {
      return json(200, state.comments.map((c) => ({ ...c })));
    }
    const one = /\/issues\/comments\/(\d+)$/.exec(path);
    if (method === "GET" && one) {
      const c = state.comments.find((x) => x.id === Number(one[1]));
      return c ? json(200, { ...c }) : json(404, {});
    }
    if (beforeWrite && method !== "GET") beforeWrite(state);
    if (method === "POST") {
      const c = { id: state.nextId++, body: JSON.parse(init.body).body };
      state.comments.push(c);
      return json(201, c);
    }
    if (method === "PATCH" && one) {
      const c = state.comments.find((x) => x.id === Number(one[1]));
      c.body = JSON.parse(init.body).body;
      return json(200, c);
    }
    if (method === "DELETE" && one) {
      state.comments = state.comments.filter((x) => x.id !== Number(one[1]));
      return json(204, null);
    }
    return json(404, {});
  };
  return { state, fetchImpl };
}

const ctx = { repository: "acme/shop", number: 7 };
const section = (key, text, commit = "abc") => ({ key, commit, body: text });
const quick = { sleep: async () => {}, random: () => 0 };

test("the first run creates the comment", async () => {
  const gh = fakeGitHub();
  await upsertSection({ ctx, token: "t", section: section("k", "Passed"), fetchImpl: gh.fetchImpl, ...quick });
  assert.equal(gh.state.comments.length, 1);
  assert.ok(gh.state.comments[0].body.startsWith(COMMENT_MARKER));
});

test("a rerun edits the same comment, never a second one", async () => {
  const gh = fakeGitHub();
  await upsertSection({ ctx, token: "t", section: section("k", "Running"), fetchImpl: gh.fetchImpl, ...quick });
  await upsertSection({ ctx, token: "t", section: section("k", "Passed"), fetchImpl: gh.fetchImpl, ...quick });
  assert.equal(gh.state.comments.length, 1);
  assert.match(gh.state.comments[0].body, /Passed/);
  assert.doesNotMatch(gh.state.comments[0].body, /Running/);
});

test("other people's comments are left alone", async () => {
  const gh = fakeGitHub({ comments: [{ id: 1, body: "LGTM" }] });
  await upsertSection({ ctx, token: "t", section: section("k", "Passed"), fetchImpl: gh.fetchImpl, ...quick });
  assert.equal(gh.state.comments[0].body, "LGTM");
  assert.equal(gh.state.comments.length, 2);
});

test("a job whose section another job overwrote writes it again", async () => {
  let raced = false;
  const gh = fakeGitHub({
    comments: [{ id: 5, body: `${COMMENT_MARKER}\n` }],
    // Another job writes its own copy of the comment right after this one.
    beforeWrite: (state) => {
      if (raced) return;
      raced = true;
      queueMicrotask(() => {
        state.comments[0].body = `${COMMENT_MARKER}\n<!-- spawndroid:section other abc -->\nOther\n<!-- /spawndroid:section -->`;
      });
    },
  });
  await upsertSection({ ctx, token: "t", section: section("mine", "Mine"), fetchImpl: gh.fetchImpl, ...quick });
  const body = gh.state.comments[0].body;
  assert.match(body, /Mine/);
  assert.match(body, /Other/);
});

test("two jobs that both created a comment fold into the older one", async () => {
  const older = `${COMMENT_MARKER}\n\n<!-- spawndroid:section a abc -->\nA\n<!-- /spawndroid:section -->`;
  const gh = fakeGitHub({ comments: [{ id: 3, body: older }] });
  // This job saw no comment and created its own: simulate by a second marker comment.
  gh.state.comments.push({
    id: 4,
    body: `${COMMENT_MARKER}\n\n<!-- spawndroid:section b abc -->\nB\n<!-- /spawndroid:section -->`,
  });
  await upsertSection({ ctx, token: "t", section: section("b", "B"), fetchImpl: gh.fetchImpl, ...quick });
  assert.equal(gh.state.comments.length, 1);
  assert.equal(gh.state.comments[0].id, 3);
  assert.match(gh.state.comments[0].body, /\nA\n[\s\S]*\nB\n/);
});

test("a token that cannot write says why instead of failing the job", async () => {
  const fetchImpl = async () => new Response(JSON.stringify({ message: "Resource not accessible by integration" }), { status: 403 });
  await assert.rejects(
    upsertSection({ ctx, token: "t", section: section("k", "x"), fetchImpl, ...quick }),
    /pull-requests: write/,
  );
});

test("three matrix jobs that share a file name, writing at once, leave one comment with three sections", async () => {
  const gh = fakeGitHub();
  // Real interleaving: every call yields, and each job waits a different time.
  const slowFetch = async (url, init) => {
    await new Promise((done) => setTimeout(done, Math.random() * 5));
    return gh.fetchImpl(url, init);
  };
  const job = (leg, i) =>
    upsertSection({
      ctx,
      token: "t",
      section: section(`${leg}|app.apk`, `**✅ Passed** · ${leg} · app.apk`),
      fetchImpl: slowFetch,
      sleep: (ms) => new Promise((done) => setTimeout(done, Math.min(ms, 20) + i * 3)),
      random: Math.random,
    });
  for (let round = 0; round < 5; round++) {
    gh.state.comments = [];
    await Promise.all(["crash", "anr", "x86only"].map(job));
    assert.equal(gh.state.comments.length, 1, `round ${round}: one comment`);
    const keys = sectionsOf(gh.state.comments[0].body).map((s) => s.key).sort();
    assert.deepEqual(keys, ["anr|app.apk", "crash|app.apk", "x86only|app.apk"], `round ${round}`);
  }
});
