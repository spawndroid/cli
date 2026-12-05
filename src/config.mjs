/**
 * `spawndroid.yaml` — parse it strictly, and detect enough of a project to
 * write one without a questionnaire.
 *
 * Strict means unknown keys fail: a typo in CI config is silently expensive,
 * so `timeout` misspelled as `timout` must not fall back to the default.
 */

import { readFileSync, readdirSync, statSync } from "node:fs"
import { basename, join, relative } from "node:path"
import { parse as parseYaml, stringify as stringifyYaml } from "yaml"

export const SPEC_FILE = "spawndroid.yaml"
export const DEVICE_ROOT = "/sdcard"
export const DEVICE_FILE_MAX_BYTES = 32 * 1024 * 1024
export const DEFAULT_TIMEOUT_SECONDS = 600

const SPEC_KEYS = [
  "version",
  "app",
  "profile",
  "command",
  "fixtures",
  "report",
  "timeout",
  "smoke",
]

/** The built-in smoke test's length when a spec names no command. */
export const DEFAULT_SMOKE_SECONDS = 30
/** A busy runner is worth waiting for in CI, where nobody reruns by hand. */
export const CI_WAIT_FOR_RUNNER_SECONDS = 600

export class SpecError extends Error {
  constructor(problems) {
    super(problems.join("\n"))
    this.name = "SpecError"
    this.problems = problems
  }
}

/** `/sdcard` or a directory under it. Mirrors the console's device-path rule. */
const DURATION = /^(\d+)([smh]?)$/i
const UNIT_SECONDS = { "": 1, s: 1, m: 60, h: 3600 }

/**
 * A `--timeout` value in whole seconds: `600`, `600s`, `10m` or `1h`. Null
 * for anything else (zero, a fraction, `10 minutes`), so a caller fails fast
 * instead of comparing a deadline against NaN forever.
 */
export function parseSeconds(raw) {
  if (typeof raw !== "string") return null
  const match = DURATION.exec(raw.trim())
  if (!match) return null
  const seconds = Number(match[1]) * UNIT_SECONDS[match[2].toLowerCase()]
  return Number.isSafeInteger(seconds) && seconds > 0 ? seconds : null
}

/** `--timeout` for a run or a spec: within the spec's own 1 to 3600 seconds. */
export const TIMEOUT_FLAG_ERROR =
  "--timeout must be seconds (or 10m, 1h) between 1 and 3600"

/** The run timeout a flag asks for, or null when it is not a valid one. */
export function runTimeoutFlag(raw) {
  const seconds = parseSeconds(raw)
  return seconds !== null && seconds <= 3600 ? seconds : null
}

export function devicePath(input) {
  if (typeof input !== "string") return null
  if (input.includes("\0") || input.includes("\\")) return null
  const trimmed = input.trim()
  if (!trimmed.startsWith("/")) return null
  const body = trimmed.replace(/\/+/g, "/").replace(/\/$/, "") || "/"
  if (body !== DEVICE_ROOT && !body.startsWith(`${DEVICE_ROOT}/`)) return null
  for (const segment of body.split("/").slice(1)) {
    if (!segment || segment === "." || segment === "..") return null
  }
  return body
}

/**
 * A string is split on whitespace for convenience; a list is exact argv.
 * Commands with quoting or shell syntax belong in the list form, e.g.
 * `command: [bash, -c, "mvn test && cp report.xml ."]`.
 */
function parseCommand(value, problems) {
  if (Array.isArray(value)) {
    if (value.length === 0) {
      problems.push(`"command" must not be empty`)
      return []
    }
    const argv = []
    for (const item of value) {
      if (typeof item !== "string" || item.trim() === "") {
        problems.push(`"command" must contain only non-empty strings`)
        return []
      }
      argv.push(item)
    }
    return argv
  }
  if (typeof value === "string") {
    const argv = value.trim().split(/\s+/).filter(Boolean)
    if (argv.length === 0) problems.push(`"command" must not be empty`)
    return argv
  }
  problems.push(`"command" must be a string or a list of strings`)
  return []
}

function parseFixtures(value, problems) {
  if (value == null) return []
  if (!Array.isArray(value)) {
    problems.push(`"fixtures" must be a list`)
    return []
  }
  const fixtures = []
  for (const item of value) {
    if (typeof item === "string") {
      fixtures.push({ local: item, device: `${DEVICE_ROOT}/Download` })
      continue
    }
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      problems.push(`each fixture must be a path or { local, device }`)
      continue
    }
    const local = typeof item.local === "string" ? item.local.trim() : ""
    const device = devicePath(item.device)
    if (!local) problems.push(`a fixture is missing "local"`)
    if (!device) {
      problems.push(
        `fixture "${local || "?"}" needs "device": an absolute directory under ${DEVICE_ROOT}`
      )
      continue
    }
    if (local) fixtures.push({ local, device })
  }
  return fixtures
}

/**
 * Parse spec text into a normalized spec. Throws SpecError listing every
 * problem at once, so one run of `check` can name them all.
 */
export function parseSpec(text, { file = SPEC_FILE } = {}) {
  let doc
  try {
    doc = parseYaml(text)
  } catch (error) {
    throw new SpecError([`${file}: ${error.message}`])
  }
  if (!doc || typeof doc !== "object" || Array.isArray(doc)) {
    throw new SpecError([`${file}: expected a mapping with at least "version" and "app"`])
  }

  const problems = []
  for (const key of Object.keys(doc)) {
    if (!SPEC_KEYS.includes(key)) {
      problems.push(`unknown key "${key}" (allowed: ${SPEC_KEYS.join(", ")})`)
    }
  }
  if (doc.version !== 1) problems.push(`"version" must be 1`)

  const app = typeof doc.app === "string" ? doc.app.trim() : ""
  if (!app) problems.push(`"app" is required; an APK path or an uploaded app slug`)

  const profile =
    doc.profile == null
      ? null
      : typeof doc.profile === "string" && doc.profile.trim()
        ? doc.profile.trim()
        : (problems.push(`"profile" must be a non-empty string`), null)

  let smoke = null
  if (doc.smoke != null) {
    if (!Number.isInteger(doc.smoke) || doc.smoke < 10 || doc.smoke > 300) {
      problems.push(`"smoke" must be whole seconds between 10 and 300`)
    } else {
      smoke = doc.smoke
    }
  }
  let command = []
  if (doc.command != null && doc.smoke != null) {
    problems.push(`set either "command" (your suite) or "smoke" (the built-in smoke test), not both`)
  } else if (doc.command != null) {
    command = parseCommand(doc.command, problems)
  } else if (doc.smoke == null) {
    problems.push(`"command" is required: your test command, or "smoke: ${DEFAULT_SMOKE_SECONDS}" for the built-in smoke test`)
  }
  const fixtures = parseFixtures(doc.fixtures, problems)

  const report =
    doc.report == null
      ? null
      : typeof doc.report === "string" && doc.report.trim()
        ? doc.report.trim()
        : (problems.push(`"report" must be a JUnit XML file, a folder of them, or a pattern`), null)

  let timeout = DEFAULT_TIMEOUT_SECONDS
  if (doc.timeout != null) {
    if (!Number.isInteger(doc.timeout) || doc.timeout <= 0 || doc.timeout > 3600) {
      problems.push(`"timeout" must be whole seconds between 1 and 3600`)
    } else {
      timeout = doc.timeout
    }
  }

  if (problems.length) throw new SpecError(problems)
  return { version: 1, app, profile, command, smoke, fixtures, report, timeout }
}

export function loadSpec(path) {
  let text
  try {
    text = readFileSync(path, "utf8")
  } catch {
    throw new SpecError([
      `no ${basename(path)} found; run \`spawndroid init\` to create one`,
    ])
  }
  return parseSpec(text, { file: basename(path) })
}

/** Render a spec object to YAML text with a stable key order. */
export function specText(spec) {
  const doc = { version: 1, app: spec.app }
  if (spec.profile) doc.profile = spec.profile
  if (spec.command.length) {
    doc.command = spec.command.length === 1 ? spec.command[0] : spec.command
  } else if (spec.smoke) {
    doc.smoke = spec.smoke
  }
  if (spec.report) doc.report = spec.report
  if (spec.timeout !== DEFAULT_TIMEOUT_SECONDS) doc.timeout = spec.timeout
  if (spec.fixtures.length) doc.fixtures = spec.fixtures
  return stringifyYaml(doc, { lineWidth: 0 })
}

/* ------------------------------------------------------------------ */
/* Project detection                                                   */
/* ------------------------------------------------------------------ */

const file = (path) => {
  try {
    return statSync(path).isFile()
  } catch {
    return false
  }
}
const read = (path) => {
  try {
    return readFileSync(path, "utf8")
  } catch {
    return null
  }
}
const list = (path) => {
  try {
    return readdirSync(path)
  } catch {
    return []
  }
}

/** `<module>/build/outputs/apk/debug/*.apk` for the project root and its children. */
function findBuiltApk(dir) {
  const bases = [dir, ...list(dir).filter((entry) => !entry.startsWith(".")).map((entry) => join(dir, entry))]
  for (const base of bases) {
    const debugDir = join(base, "build", "outputs", "apk", "debug")
    for (const name of list(debugDir)) {
      if (name.endsWith(".apk")) return join(debugDir, name)
    }
  }
  return null
}

/** The JDK a module targets, never below 17 (AGP 8). Same rule as the console. */
function jdkOf(source) {
  const match =
    source.match(/JavaVersion\.VERSION_(\d+)\b/) ??
    source.match(/jvmTarget\s*=\s*["']?(\d+)/) ??
    source.match(/jvmToolchain\((\d+)\)/)
  return Math.max(17, match ? Number(match[1]) : 17)
}

/** Module paths named by settings.gradle(.kts) `include` lines, either form. */
function gradleIncludes(settings) {
  const code = settings.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "")
  const modules = []
  for (const line of code.matchAll(/^\s*include\b[ \t(]*([^\n]*)/gm)) {
    for (const name of line[1].matchAll(/["']([^"']+)["']/g)) {
      modules.push(name[1].replace(/^:/, ""))
    }
  }
  return [...new Set(modules)]
}

/**
 * The Android application module(s): included modules whose build applies
 * the application plugin (`com.android.application`, or a version-catalog
 * alias like `libs.plugins.android.application`), whatever they are named.
 */
function gradleAppModules(dir) {
  const settings = read(join(dir, "settings.gradle.kts")) ?? read(join(dir, "settings.gradle"))
  if (!settings) return []
  const apps = []
  for (const modulePath of gradleIncludes(settings)) {
    const path = modulePath.split(":").join("/")
    for (const buildFile of ["build.gradle.kts", "build.gradle"]) {
      const source = read(join(dir, path, buildFile)) ?? ""
      if (/\bandroid\.application\b/.test(source)) {
        apps.push({
          module: modulePath,
          path,
          name: modulePath.split(":").pop(),
          jdk: jdkOf(source),
          // Flavors put the APK at app-<flavor>-debug.apk: build, but ask.
          flavored: /productFlavors|android[.-]application[.-]flavors/.test(source),
        })
        break
      }
    }
  }
  return apps
}

/**
 * The module the workflow builds: the only app module, else `:app` among
 * several. Several without `:app` builds them all (root `assembleDebug`) and
 * leaves the APK to the user (`apps` lists the candidates).
 */
function gradleApp(dir) {
  // The workflow runs ./gradlew: without the wrapper there is no build step.
  if (!file(join(dir, "gradlew"))) return { app: null, apps: [] }
  const apps = gradleAppModules(dir)
  if (apps.length === 1) return { app: apps[0], apps }
  if (apps.length > 1) return { app: apps.find((a) => a.module === "app") ?? null, apps }
  return { app: null, apps }
}

function detectApp(dir) {
  const built = findBuiltApk(dir)
  if (built) return { app: relative(dir, built), note: null }
  const { app: gradle, apps } = gradleApp(dir)
  if (gradle?.flavored) {
    return {
      app: null,
      note: `:${gradle.module} has product flavors; the workflow builds them all, pass --app with the APK to test`,
    }
  }
  if (gradle) {
    return {
      app: join(gradle.path, "build", "outputs", "apk", "debug", `${gradle.name}-debug.apk`),
      note: `the workflow builds it with ./gradlew ${gradleTask(gradle)}; build it locally before a local run`,
    }
  }
  if (apps.length > 1) {
    const names = apps.map((a) => `:${a.module}`).join(", ")
    return {
      app: null,
      note: `several app modules (${names}); the workflow builds them all, pass --app with the APK to test`,
    }
  }
  return { app: null, note: null }
}

function detectStack(dir) {
  const packageJson = read(join(dir, "package.json"))
  if (packageJson) {
    try {
      const pkg = JSON.parse(packageJson)
      const deps = { ...(pkg.dependencies ?? {}), ...(pkg.devDependencies ?? {}) }
      const conf = ["wdio.conf.mjs", "wdio.conf.js", "wdio.conf.ts", "wdio.conf.cjs"].find(
        (name) => file(join(dir, name))
      )
      if (deps.webdriverio || conf) {
        return { stack: "node", command: ["npx", "wdio", "run", conf ?? "wdio.conf.js"] }
      }
    } catch {
      /* malformed package.json is the user's build's problem, not init's */
    }
  }
  if (file(join(dir, "pom.xml"))) {
    return { stack: "maven", command: ["mvn", "test"] }
  }
  const requirements = read(join(dir, "requirements.txt")) ?? ""
  if (/appium/i.test(requirements) || file(join(dir, "pytest.ini"))) {
    return { stack: "python", command: ["pytest", "-q"] }
  }
  const gradle = read(join(dir, "settings.gradle.kts")) ?? read(join(dir, "settings.gradle"))
  if (gradle) {
    // `./gradlew test` runs JVM unit tests on the CI runner and never touches
    // the device. With no suite to name, the built-in smoke test is the honest
    // default: open the app on the device and check it stays up.
    return { stack: "gradle", command: null }
  }
  return { stack: null, command: null }
}

function detectReport(dir, stack, command) {
  if (stack === "maven") {
    const reports = list(join(dir, "target", "surefire-reports")).filter((name) =>
      name.endsWith(".xml")
    )
    if (reports.length === 1) return { report: join("target", "surefire-reports", reports[0]), note: null }
    if (reports.length > 1) {
      return { report: null, note: "JUnit files in target/surefire-reports are attached automatically" }
    }
  }
  if (stack === "node" && file(join(dir, "reports", "junit.xml"))) {
    return { report: join("reports", "junit.xml"), note: null }
  }
  if (stack === "python") {
    return {
      report: null,
      note: "add --junitxml=junit.xml to the pytest command, then set \"report\": junit.xml",
    }
  }
  if (stack === "gradle") {
    return {
      report: null,
      note: "runs the smoke test; for your Appium suite set \"command\" (it gets SPAWNDROID_WD_URL)",
    }
  }
  void command
  return { report: null, note: null }
}

/** Setup steps the generated workflow needs before running the tests. */
function setupSteps(dir, stack) {
  if (stack === "maven") {
    return [
      {
        uses: "actions/setup-java@v4",
        with: { "distribution": "temurin", "java-version": "17" },
      },
    ]
  }
  if (stack === "python") {
    return [
      { uses: "actions/setup-python@v5", with: { "python-version": "3.12" } },
      { name: "Install dependencies", run: "pip install -r requirements.txt" },
    ]
  }
  if (stack === "node") {
    const steps = [
      { uses: "actions/setup-node@v4", with: { "node-version": "22" } },
    ]
    if (file(join(dir, "pnpm-lock.yaml"))) {
      steps.push({ uses: "pnpm/action-setup@v4" })
      steps.push({ name: "Install dependencies", run: "pnpm install --frozen-lockfile" })
    } else if (file(join(dir, "yarn.lock"))) {
      steps.push({ name: "Install dependencies", run: "yarn install --frozen-lockfile" })
    } else {
      steps.push({ name: "Install dependencies", run: "npm ci" })
    }
    return steps
  }
  return []
}

/**
 * Inspect a project to pre-fill the spec. Everything it returns is a guess;
 * `init` prints each value before writing so the guess is visible.
 */
export function detectProject(dir) {
  const app = detectApp(dir)
  const { stack, command } = detectStack(dir)
  const report = detectReport(dir, stack, command)
  const gradle = stack === "gradle" ? gradleApp(dir) : { app: null, apps: [] }
  return {
    stack,
    app: app.app,
    appNote: app.note,
    command,
    smoke: stack === "gradle" ? DEFAULT_SMOKE_SECONDS : null,
    report: report.report,
    reportNote: report.note,
    // The Android build the workflow runs before the device, as the console's
    // GitHub setup does: the PR's own APK, not a stale one.
    build: gradle.app
      ? { task: gradleTask(gradle.app), jdk: gradle.app.jdk }
      : gradle.apps.length
        ? { task: "assembleDebug", jdk: Math.max(...gradle.apps.map((a) => a.jdk)) }
        : null,
    setup: setupSteps(dir, stack),
  }
}

function gradleTask(gradle) {
  return `:${gradle.module}:assembleDebug`
}

/**
 * Seconds `run` waits for a busy runner: the flag, else
 * SPAWNDROID_WAIT_FOR_RUNNER, else 600 on GitHub Actions (a parallel matrix
 * would otherwise fail every leg past the plan's runners) and 0 elsewhere.
 * NaN for a value that is not whole seconds.
 */
export function waitForRunnerSeconds(flag, env = process.env) {
  const named = flag ?? env.SPAWNDROID_WAIT_FOR_RUNNER?.trim() ?? ""
  if (named === "") return env.GITHUB_ACTIONS === "true" ? CI_WAIT_FOR_RUNNER_SECONDS : 0
  const seconds = Number(named)
  return Number.isInteger(seconds) && seconds >= 0 ? seconds : Number.NaN
}

/* ------------------------------------------------------------------ */
/* Workflow generation                                                 */
/* ------------------------------------------------------------------ */

function stepLines(step) {
  if (step.uses) {
    const lines = [`      - uses: ${step.uses}`]
    if (step.with) {
      lines.push("        with:")
      for (const [key, value] of Object.entries(step.with)) {
        lines.push(`          ${key}: ${value}`)
      }
    }
    return lines
  }
  if (!step.name) return [`      - run: ${step.run}`]
  return [`      - name: ${step.name}`, `        run: ${step.run}`]
}

/**
 * GitHub gives pull requests from forks no repository secrets, so the step
 * that talks to Spawndroid runs only for branches of the repository itself.
 */
const SAME_REPO = "github.event.pull_request.head.repo.full_name == github.repository"
const FORK = "github.event.pull_request.head.repo.full_name != github.repository"

/**
 * The workflow `init` writes. The console's GitHub setup renders the same
 * file (apps/app/lib/ci-files.ts in the monorepo): both are pinned to
 * test/fixtures/workflow-gradle.yml, byte for byte, so change them together.
 */
export function workflowText({ setup = [], build = null, version, specFile = SPEC_FILE }) {
  const lines = [
    "name: spawndroid",
    "on:",
    "  pull_request:",
    // A new push to the pull request cancels its older run; the CLI tears the
    // device down on the cancel, so the minutes stop with it.
    "concurrency:",
    "  group: spawndroid-${{ github.event.pull_request.number || github.ref }}",
    "  cancel-in-progress: true",
    "jobs:",
    "  test:",
    "    runs-on: ubuntu-latest",
    "    timeout-minutes: 30",
    "    steps:",
    "      - uses: actions/checkout@v7",
  ]
  const steps = build
    ? [
        {
          uses: "actions/setup-java@v6",
          with: { distribution: "temurin", "java-version": build.jdk },
        },
        { uses: "gradle/actions/setup-gradle@v6" },
        { run: `./gradlew ${build.task}` },
      ]
    : setup
  for (const step of steps) lines.push(...stepLines(step))
  lines.push(
    `      - uses: spawndroid/cli@v${version}`,
    `        if: ${SAME_REPO}`,
    "        with:",
    "          api-key: ${{ secrets.SPAWNDROID_API_KEY }}",
    ...(specFile === SPEC_FILE ? [] : [`          config: ${specFile}`]),
    "      - name: Pull request from a fork",
    `        if: ${FORK}`,
    '        run: echo "::notice::Pull requests from forks get no repository secrets, so Spawndroid skipped this one. Push the branch to ${{ github.repository }}, or a maintainer can re-run it from a branch there."',
    ""
  )
  return lines.join("\n")
}
