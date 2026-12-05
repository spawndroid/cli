/**
 * The PR bot: run the build (a smoke test or the user's suite), then say how
 * it went on the pull request in one comment, and in the job summary.
 *
 * "Could not run" (no device, minutes used up, a build that would not
 * install) is kept apart from pass and fail, the same rule the console uses
 * for platform issues. The exit code stays the CLI's (0, 1, 2); the Action
 * decides from `status` whether a "could not run" fails the job.
 */

import { basename } from "node:path";

import { pullRequestContext, upsertSection } from "./github.mjs";
import { renderSection, sectionKey } from "./pr-comment.mjs";
import { EXIT_INFRA, EXIT_PASSED, executeRun } from "./run.mjs";

const MINUTES_CODES = new Set(["PLAN_DEVICE_MINUTES_EXHAUSTED", "device-minutes"]);
const POOL_CODES = new Set([
  "free_pool_full",
  "ci_pool_full",
  "paid_pool_empty",
  "paid_pool_full",
  "paid_pool_max",
  "paid_pool_unavailable",
  "CAPACITY_EXHAUSTED",
]);

/** Why a run could not happen, for someone who has never seen the console. */
function plainReason(code) {
  if (!code) return "The device could not be started.";
  if (POOL_CODES.has(code)) return "No device was free.";
  switch (code) {
    case "PLAN_RUNNER_LIMIT":
    case "concurrency":
      return "All of this workspace's devices are busy with other runs.";
    case "DEVICE_BOOT_TIMEOUT":
      return "The device took too long to start.";
    case "BUILD_EXPIRED":
      return "The build expired. Hobby builds are kept for 7 days.";
    case "APP_LAUNCH_FAILED":
      return "The app could not be opened on the device.";
    case "NO_APK":
      return "No APK was found where the workflow points.";
    case "SEVERAL_APKS":
      return "More than one APK matched. Point the workflow at one file.";
    default:
      return "The device could not be started.";
  }
}

/** The comment's status for a finished `executeRun`, with the console's ended read. */
export function classify(outcome, ended, mode) {
  if (outcome.result === "cancelled") return { status: "cancelled", reason: null, fault: null };
  if (outcome.exitCode === EXIT_INFRA) {
    const code = outcome.errorCode ?? ended?.errorCode ?? null;
    if (MINUTES_CODES.has(code)) return { status: "minutes_out", reason: null, fault: null };
    if (code?.startsWith("INSTALL_") || code?.startsWith("AAB_")) {
      // The console's registry says whose fault it was, as its failure split
      // does: a wrong-architecture APK is the build's, a host error is not.
      // Older consoles do not say; then every install failure is the build's.
      const responsible = ended?.errorResponsible ?? "user";
      return responsible === "user"
        ? { status: "install_failed", reason: null, fault: null, errorTitle: ended?.errorTitle ?? null }
        : { status: "could_not_run", reason: "The device could not install the build.", fault: null };
    }
    return { status: "could_not_run", reason: plainReason(code), fault: null };
  }
  const fault = ended?.fault ?? null;
  if (outcome.result === "passed") return { status: "passed", reason: null, fault };
  if (fault) return { status: fault.kind === "anr" ? "not_responding" : "crashed", reason: null, fault };
  if (mode === "smoke") return { status: "crashed", reason: null, fault: null };
  return { status: "failed", reason: null, fault: null };
}

const EVIDENCE = /FATAL EXCEPTION|Fatal signal \d+|ANR in /;
const MAX_BLOCK = 40;

/** The pid of a logcat line, in threadtime or brief format. */
function pidOf(line) {
  return (
    /^\d\d-\d\d \S+\s+(\d+)\s+\d+\s+[VDIWEFA]\s/.exec(line)?.[1] ??
    /^(?:\d\d-\d\d \S+\s+)?[VDIWEFA]\/[^(]*\(\s*(\d+)\)/.exec(line)?.[1] ??
    null
  );
}

/**
 * The first crash or ANR in the log and the lines after it from the same
 * process: the app's own stack, never another app's lines.
 */
export function firstErrorBlock(lines) {
  if (!Array.isArray(lines)) return null;
  const start = lines.findIndex((line) => EVIDENCE.test(line));
  if (start < 0) return null;
  const pid = pidOf(lines[start]);
  const block = [lines[start]];
  for (const line of lines.slice(start + 1)) {
    if (block.length >= MAX_BLOCK) break;
    if (pid && pidOf(line) === pid) block.push(line);
  }
  return block;
}

/** The matrix leg's plain values as [key, value] pairs, or null outside a matrix. */
function matrixEntries(json) {
  let matrix;
  try {
    matrix = JSON.parse(json ?? "null");
  } catch {
    return null;
  }
  if (!matrix || typeof matrix !== "object" || Array.isArray(matrix)) return null;
  const entries = Object.entries(matrix)
    .filter(([, v]) => ["string", "number", "boolean"].includes(typeof v))
    .map(([k, v]) => [k, String(v)]);
  return entries.length ? entries : null;
}

/**
 * The matrix leg's identity for the section key: its raw values. Unchanged
 * since 0.3.0, so a rerun updates that comment's sections in place.
 */
export function matrixKey(json) {
  return matrixEntries(json)?.map(([, v]) => v).join(" · ") ?? null;
}

/**
 * The matrix leg as words for the headline. A value that reads on its own
 * ("anr", "faultlab-crash.apk") stays bare; a number or a flag means nothing
 * without its key, so it is named: "dup 2", "minify true".
 */
export function matrixLabel(json) {
  return (
    matrixEntries(json)
      ?.map(([k, v]) => (/[a-z]/i.test(v) && v !== "true" && v !== "false" ? v : `${k} ${v}`))
      .join(" · ") ?? null
  );
}

const FORK_NOTE =
  "### Spawndroid\n\nThis pull request comes from a fork, so it can't use this repository's secrets. A maintainer can test it by pushing the branch to this repository.\n";

export async function runPrBot({
  spec,
  specDir,
  env = process.env,
  apiKey,
  baseUrl,
  api,
  waitForRunnerSeconds = 0,
  /** NO_APK or SEVERAL_APKS when the app path matched no file or many. */
  appError = null,
  executeRunImpl = executeRun,
  upsert = upsertSection,
  writeSummary,
  notice = (line) => console.log(line),
  log = (...args) => console.error(...args),
}) {
  const pr = pullRequestContext(env);
  const token = env.SPAWNDROID_GITHUB_TOKEN || env.GITHUB_TOKEN || "";
  const mode = spec.command?.length ? "command" : "smoke";
  const build = basename(spec.app);
  // What tells this job's run from the others' in one comment: the label the
  // workflow gave, else the matrix leg. The job id is always in the key, so
  // two jobs never share a section, but only a label or a leg is shown.
  const explicit = env.SPAWNDROID_LABEL?.trim() || null;
  const label = explicit || matrixLabel(env.SPAWNDROID_MATRIX);
  const commit = pr?.headSha ?? env.GITHUB_SHA ?? "";
  const common = {
    key: sectionKey(env.GITHUB_JOB, explicit || matrixKey(env.SPAWNDROID_MATRIX), build, spec.profile),
    label,
    build,
    device: spec.profile ?? null,
    commit,
    mode,
    smokeSeconds: spec.smoke,
    repoIsPrivate: pr?.isPrivate ?? true,
    upgradeUrl: `${baseUrl}/dashboard/settings/plans`,
  };

  const comment = async (view) => {
    if (!pr || !token) return;
    try {
      await upsert({
        ctx: pr,
        token,
        section: { key: common.key, commit, body: renderSection(view) },
        // Set by Actions; points at the right API on GitHub Enterprise too.
        ...(env.GITHUB_API_URL ? { apiUrl: env.GITHUB_API_URL } : {}),
      });
    } catch (error) {
      notice(`::warning::Spawndroid could not comment on the pull request: ${error.message}`);
    }
  };

  if (!apiKey) {
    if (pr?.isFork) {
      await writeSummary(FORK_NOTE);
      notice("::notice::Spawndroid skipped this run: pull requests from forks have no access to the SPAWNDROID_API_KEY secret.");
      return { exitCode: EXIT_PASSED, status: "fork" };
    }
    const view = { ...common, status: "no_key" };
    await comment(view);
    await writeSummary(`### Spawndroid\n\n${renderSection(view)}\n`);
    notice("::error::SPAWNDROID_API_KEY is not set. Add it in Settings, Secrets and variables, Actions.");
    return { exitCode: EXIT_INFRA, status: "no_key" };
  }

  await comment({ ...common, status: "running" });
  const outcome = appError
    ? { exitCode: EXIT_INFRA, result: "failed", sessionId: null, errorCode: appError }
    : await executeRunImpl({
        // The comment shows the screen the run ended on.
        spec: { ...spec, captureScreen: true },
        specDir,
        api,
        env,
        waitForRunnerSeconds,
        log,
      });
  const ended = outcome.sessionId ? await api.getSession(outcome.sessionId).catch(() => null) : null;
  const { status, reason, fault, errorTitle = null } = classify(outcome, ended, mode);
  // A link anyone can open, for a pull request. A private repository gets one
  // only when the workspace allowed it; otherwise the run page is linked.
  const publicUrl =
    pr && outcome.sessionId && api.createPublicLink
      ? await api.createPublicLink(outcome.sessionId, pr.isPrivate).catch(() => null)
      : null;
  const logcat =
    fault && outcome.sessionId
      ? firstErrorBlock(await api.getLogcat(outcome.sessionId).catch(() => null))
      : null;
  const view = {
    ...common,
    status,
    reason,
    fault,
    closedOnItsOwn: Boolean(outcome.closedOnItsOwn),
    runUrl: outcome.runUrl ?? null,
    publicUrl,
    screenshotUrl: outcome.closed?.screenshotUrl ?? null,
    errorTitle,
    videoStored: Boolean(outcome.closed?.videoStored),
    durationSeconds: ended?.durationSeconds,
    minutesUsed: ended?.minutesUsed,
    previewUrl: ended?.previewUrl ?? null,
    logcat,
    planLabel: outcome.workspace?.planLabel ?? null,
  };
  await comment(view);
  await writeSummary(`### Spawndroid\n\n${renderSection(view)}\n`);
  return { ...outcome, status };
}
