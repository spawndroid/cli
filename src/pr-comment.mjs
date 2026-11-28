/**
 * The PR bot's comment: one per pull request, one section per build and
 * device, rewritten in place on every push.
 *
 * Pure: the outcome goes in, Markdown comes out. The words are for the
 * person reading the pull request, so they never carry codes, ids, API
 * paths or dashes; the run page has the detail.
 */

/** Marks the bot's comment. The console's GitHub App steps aside when it sees it. */
export const COMMENT_MARKER = "<!-- spawndroid:pr-bot -->";

const HEADER = `${COMMENT_MARKER}\n### Spawndroid\n`;
const FOOTER = "<sub>Updated on every push.</sub>";
const SECTION = /<!-- spawndroid:section (\S+) (\S+) -->\n([\s\S]*?)\n<!-- \/spawndroid:section -->/g;
const MAX_LOG_LINES = 40;

/** A section id that is safe inside an HTML comment: the build, then the device. */
export function sectionKey(label, device) {
  const clean = (value) =>
    String(value)
      .replace(/[^\w.]+/g, "-")
      .replace(/^-+|-+$/g, "");
  return device ? `${clean(label)}|${clean(device)}` : clean(label);
}

/** The app's own text, shown as code so it cannot mention people or add markup. */
function code(text) {
  const flat = inert(String(text).replace(/`+/g, " ").replace(/\s+/g, " ").trim());
  return `\`${flat}\``;
}

/** No markup and no comment markers: the app's text can never close a section. */
function inert(text) {
  return text.replaceAll("<", "‹").replaceAll(">", "›");
}

function duration(seconds) {
  const s = Math.max(0, Math.round(seconds));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
}

function minutes(n) {
  return `${n} device minute${n === 1 ? "" : "s"} used`;
}

/** "The app crashed: `X`" for a crash; an ANR's reason is already a sentence. */
function faultSentence(fault) {
  if (fault.kind === "anr") return `${fault.summary ?? fault.title}.`;
  return fault.summary ? `${fault.title}: ${code(fault.summary)}` : `${fault.title}.`;
}

const HEADLINES = {
  running: "⏳ Running",
  passed: "✅ Passed",
  crashed: "❌ Crashed",
  not_responding: "❌ Not responding",
  failed: "❌ Failed",
  could_not_run: "⚪ Could not run",
  install_failed: "⚪ Could not run",
  minutes_out: "⚪ Could not run",
  no_key: "⚪ Could not run",
};

function explanation(o) {
  switch (o.status) {
    case "running":
      return "Testing this build on a device.";
    case "passed": {
      const what =
        o.mode === "smoke"
          ? `The app opened and stayed running for ${o.smokeSeconds} seconds.`
          : "Your tests passed.";
      if (!o.fault) return what;
      const verb = o.fault.kind === "anr" ? "stopped responding" : "crashed";
      const times = o.fault.count === 1 ? "once" : `${o.fault.count} times`;
      const detail = o.fault.summary ? `: ${code(o.fault.summary)}` : ".";
      return `${what}\nThe app ${verb} ${times} during the run${detail}`;
    }
    case "crashed":
    case "not_responding": {
      if (!o.fault) return "The app closed on its own.";
      const lines = [faultSentence(o.fault)];
      if (o.fault.frame) lines.push(`at ${code(o.fault.frame)}`);
      return lines.join("\n");
    }
    case "failed":
      return "Your test command failed. The run has the details.";
    case "could_not_run":
      return `${o.reason ?? "The device could not be started."} This doesn't count as a pass or a fail. Rerun the job.`;
    case "install_failed":
      return "The build failed to install. Check minSdk and that it includes arm64 libraries.";
    case "minutes_out": {
      const plan = o.planLabel ? ` on ${o.planLabel}` : "";
      return `This month's device minutes${plan} are used up. [Upgrade](${o.upgradeUrl}) or wait for them to reset.`;
    }
    case "no_key":
      return "Add `SPAWNDROID_API_KEY` in Settings, Secrets and variables, Actions. [How to set it up](https://docs.spawndroid.io/docs/guides/test-every-pr)";
    default:
      return "";
  }
}

const RAN = new Set(["passed", "crashed", "not_responding", "failed"]);

/** One build on one device, at one commit. */
export function renderSection(o) {
  const where = [o.label, o.device ? `on ${o.device}` : null].filter(Boolean).join(" ");
  const lines = [
    `**${HEADLINES[o.status] ?? o.status}** · ${where} · \`${String(o.commit).slice(0, 7)}\``,
    explanation(o),
  ];
  if (RAN.has(o.status) || o.status === "running") {
    lines.push("");
    if (o.previewUrl) {
      lines.push(`**[▶ Try it live](${o.previewUrl})** · this build in your browser, no account needed`);
    } else if (o.repoIsPrivate) {
      lines.push("Connect the Spawndroid GitHub App to add a live link.");
    } else {
      lines.push("Live preview is off for this repository.");
    }
  }
  if (RAN.has(o.status) && o.runUrl) {
    const parts = [
      o.videoStored ? `[Watch the recording](${o.runUrl})` : `[Open the run](${o.runUrl})`,
    ];
    if (Number.isFinite(o.durationSeconds)) parts.push(`${duration(o.durationSeconds)} run`);
    if (Number.isFinite(o.minutesUsed)) parts.push(minutes(o.minutesUsed));
    lines.push(parts.join(" · "));
  }
  if (o.logcat?.length) {
    const log = o.logcat
      .slice(0, MAX_LOG_LINES)
      .map((line) => inert(line.replaceAll("```", "'''")))
      .join("\n");
    lines.push(
      "",
      "<details><summary>First error in the log</summary>",
      "",
      "```",
      log,
      "```",
      "",
      "</details>",
    );
  }
  return lines.join("\n");
}

function parse(body) {
  const sections = [];
  if (!body) return sections;
  for (const match of body.matchAll(SECTION)) {
    sections.push({ key: match[1], commit: match[2], body: match[3] });
  }
  return sections;
}

function render(sections) {
  const parts = sections.map(
    (s) => `<!-- spawndroid:section ${s.key} ${s.commit} -->\n${s.body}\n<!-- /spawndroid:section -->`,
  );
  return [HEADER, ...parts, FOOTER].join("\n\n");
}

/**
 * The comment with one section put in: it replaces the section with the same
 * key, and drops sections from other commits, so the comment only ever shows
 * the newest push.
 */
export function mergeSection(existing, section) {
  const kept = parse(existing).filter((s) => s.commit === section.commit);
  const at = kept.findIndex((s) => s.key === section.key);
  if (at >= 0) kept[at] = section;
  else kept.push(section);
  return render(kept);
}

/** Every section of a comment, for folding duplicate comments into one. */
export function sectionsOf(body) {
  return parse(body);
}
