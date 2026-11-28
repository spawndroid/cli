/**
 * The pull request a run belongs to, and the one comment the bot keeps on it.
 *
 * Matrix jobs write to the same comment at the same time and GitHub has no
 * conditional edit for comments, so every write is checked by reading the
 * comment back: a job whose section another job overwrote writes it again.
 */

import { readFileSync } from "node:fs";

import { COMMENT_MARKER, mergeSection, sectionsOf } from "./pr-comment.mjs";

/** The pull request this job runs for, or null on any other event. */
export function pullRequestContext(env) {
  if (!env.GITHUB_EVENT_PATH || !env.GITHUB_REPOSITORY) return null;
  let event;
  try {
    event = JSON.parse(readFileSync(env.GITHUB_EVENT_PATH, "utf8"));
  } catch {
    return null;
  }
  const pull = event?.pull_request;
  if (!pull?.number || !pull.head?.sha) return null;
  const head = pull.head.repo?.full_name ?? null;
  return {
    repository: env.GITHUB_REPOSITORY,
    number: pull.number,
    headSha: pull.head.sha,
    // A deleted fork has no head repo; it is still not this repository.
    isFork: head !== env.GITHUB_REPOSITORY,
    isPrivate: Boolean(event.repository?.private ?? pull.base?.repo?.private),
  };
}

class GitHubError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function client({ token, fetchImpl, apiUrl }) {
  return async (method, path, body) => {
    const response = await fetchImpl(`${apiUrl}${path}`, {
      method,
      headers: {
        Accept: "application/vnd.github+json",
        Authorization: `Bearer ${token}`,
        "X-GitHub-Api-Version": "2022-11-28",
        ...(body ? { "Content-Type": "application/json" } : {}),
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    if (response.status === 403 || response.status === 401) {
      throw new GitHubError(
        response.status,
        "the workflow token cannot comment; add `permissions: pull-requests: write` to the job",
      );
    }
    if (!response.ok) {
      throw new GitHubError(response.status, `GitHub answered ${response.status} to ${method} ${path}`);
    }
    return response.status === 204 ? null : response.json();
  };
}

const PAGES = 10;

async function botComments(gh, base, number) {
  const mine = [];
  for (let page = 1; page <= PAGES; page++) {
    const list = await gh("GET", `${base}/${number}/comments?per_page=100&page=${page}`);
    mine.push(...list.filter((c) => c.body?.startsWith(COMMENT_MARKER)));
    if (list.length < 100) break;
  }
  return mine.sort((a, b) => a.id - b.id);
}

/**
 * Put one section into the pull request's comment, creating the comment on
 * the first run. Duplicates left by two jobs that created it at once are
 * folded into the oldest.
 */
export async function upsertSection({
  ctx,
  token,
  section,
  fetchImpl = globalThis.fetch,
  apiUrl = "https://api.github.com",
  attempts = 8,
  sleep = (ms) => new Promise((done) => setTimeout(done, ms)),
  random = Math.random,
}) {
  const gh = client({ token, fetchImpl, apiUrl });
  const base = `/repos/${ctx.repository}/issues`;
  for (let attempt = 1; attempt <= attempts; attempt++) {
    const found = await botComments(gh, base, ctx.number);
    if (found.length === 0) {
      await gh("POST", `${base}/${ctx.number}/comments`, { body: mergeSection(null, section) });
    } else {
      const [keep, ...extra] = found;
      let body = keep.body;
      for (const other of extra) {
        for (const s of sectionsOf(other.body)) {
          if (s.key !== section.key && s.commit === section.commit) body = mergeSection(body, s);
        }
      }
      body = mergeSection(body, section);
      if (body !== keep.body) await gh("PATCH", `${base}/comments/${keep.id}`, { body });
      for (const other of extra) {
        // Another job may have folded the same duplicate a moment earlier.
        await gh("DELETE", `${base}/comments/${other.id}`).catch((error) => {
          if (error.status !== 404) throw error;
        });
      }
    }
    // Let concurrent writers land, then look again. Jobs that each created a
    // comment at once see duplicates here, and the next pass folds them, so a
    // job only stops once there is one comment and its section is in it.
    await sleep(500 + Math.floor(random() * 1000));
    const after = await botComments(gh, base, ctx.number);
    if (after.length !== 1) continue;
    const mine = sectionsOf(after[0].body).find((s) => s.key === section.key);
    if (mine && mine.body === section.body && mine.commit === section.commit) return after[0].id;
  }
  throw new GitHubError(409, "another job kept rewriting the pull request comment");
}
