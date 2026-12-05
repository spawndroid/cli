/**
 * `spawndroid init` — detect the project, ask only for the gaps, write the
 * spec and a workflow. Detection first, questionnaire never.
 */

import { existsSync, mkdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { createInterface } from "node:readline/promises"

import {
  DEFAULT_SMOKE_SECONDS,
  DEFAULT_TIMEOUT_SECONDS,
  SpecError,
  TIMEOUT_FLAG_ERROR,
  detectProject,
  runTimeoutFlag,
  specText,
  workflowText,
} from "./config.mjs"

const WORKFLOW_PATH = join(".github", "workflows", "spawndroid.yml")

function splitCommand(value) {
  return value.trim().split(/\s+/).filter(Boolean)
}

function makeAsker(interactive) {
  return async (question, fallback) => {
    if (!interactive) return fallback ?? null
    const rl = createInterface({ input: process.stdin, output: process.stderr })
    try {
      const shown = fallback ? `${question} [${fallback}]: ` : `${question}: `
      const answer = (await rl.question(shown)).trim()
      return answer || fallback || null
    } finally {
      rl.close()
    }
  }
}

export async function runInit({
  dir,
  configPath,
  flags,
  version,
  stdout = (...args) => console.log(...args),
  stderr = (...args) => console.error(...args),
  interactive = Boolean(process.stdin.isTTY),
}) {
  const detection = detectProject(dir)
  const ask = makeAsker(interactive)

  const app =
    flags.app ?? detection.app ?? (await ask("Path to the APK to upload", null))
  const commandValue =
    flags.command ?? (detection.command ? detection.command.join(" ") : null)
  // A detected Android app with no suite runs the built-in smoke test.
  const smokeDefault = flags.command ? null : detection.smoke
  const command =
    commandValue ??
    (smokeDefault ? null : await ask("Test command (e.g. mvn test)", null))
  const report = flags.report ?? detection.report ?? ""
  const profile = flags.profile ?? ""
  const timeout =
    flags.timeout === undefined ? DEFAULT_TIMEOUT_SECONDS : runTimeoutFlag(flags.timeout)

  const problems = []
  if (!app) problems.push("an APK path is required; pass --app <path>")
  if (!command && !smokeDefault) {
    problems.push('a test command is required; pass --command "mvn test"')
  }
  if (timeout === null) problems.push(TIMEOUT_FLAG_ERROR)
  if (problems.length) throw new SpecError(problems)

  const spec = {
    version: 1,
    app,
    profile: profile || null,
    command: command ? splitCommand(command) : [],
    smoke: command ? null : smokeDefault,
    fixtures: [],
    report: report || null,
    timeout,
  }

  stdout("spawndroid init")
  stdout(`  app      ${app}${detection.appNote ? `  (${detection.appNote})` : ""}`)
  stdout(
    `  command  ${spec.command.length ? spec.command.join(" ") : `smoke test, ${spec.smoke ?? DEFAULT_SMOKE_SECONDS}s (opens the app and checks it stays up)`}`
  )
  stdout(`  report   ${spec.report ?? "none"}`)
  stdout(`  profile  ${spec.profile ?? "default"}`)
  if (detection.reportNote) stderr(`note: ${detection.reportNote}`)

  if (existsSync(configPath) && !flags.force) {
    throw new SpecError([`${configPath} already exists; pass --force to overwrite`])
  }
  writeFileSync(configPath, specText(spec))
  stdout(`wrote ${configPath}`)

  if (flags.workflow !== false) {
    const workflowPath = join(dir, WORKFLOW_PATH)
    if (existsSync(workflowPath) && !flags.force) {
      stderr(`note: ${WORKFLOW_PATH} already exists; left untouched (use --force to rewrite)`)
    } else {
      mkdirSync(join(dir, ".github", "workflows"), { recursive: true })
      writeFileSync(
        workflowPath,
        workflowText({ setup: detection.setup, build: detection.build, version })
      )
      stdout(`wrote ${WORKFLOW_PATH}`)
    }
  }

  stdout("")
  stdout("Next:")
  stdout("  export SPAWNDROID_API_KEY=…   # https://app.spawndroid.io/dashboard/settings/api, upload scope")
  stdout("  npx spawndroid check")
  stdout("  npx spawndroid run")
  return 0
}
