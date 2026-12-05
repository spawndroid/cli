import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"

import {
  SpecError,
  detectProject,
  parseSpec,
  specText,
  parseSeconds,
  waitForRunnerSeconds,
  workflowText,
} from "../src/config.mjs"

function dir() {
  return mkdtempSync(join(tmpdir(), "spawndroid-config-"))
}

test("parses a minimal spec", () => {
  const spec = parseSpec(`version: 1
app: build/app.apk
command: mvn test
`)
  assert.equal(spec.app, "build/app.apk")
  assert.deepEqual(spec.command, ["mvn", "test"])
  assert.deepEqual(spec.fixtures, [])
  assert.equal(spec.report, null)
  assert.equal(spec.timeout, 600)
})

test("a list command is exact argv", () => {
  const spec = parseSpec(`version: 1
app: app
command: [bash, -c, "mvn test && cp report.xml ."]
`)
  assert.deepEqual(spec.command, ["bash", "-c", "mvn test && cp report.xml ."])
})

test("fixtures accept a shorthand and an explicit device directory", () => {
  const spec = parseSpec(`version: 1
app: app
command: run
fixtures:
  - test/fixtures/a.jpg
  - local: test/fixtures/b.json
    device: /sdcard/Pictures
`)
  assert.deepEqual(spec.fixtures, [
    { local: "test/fixtures/a.jpg", device: "/sdcard/Download" },
    { local: "test/fixtures/b.json", device: "/sdcard/Pictures" },
  ])
})

test("unknown keys are errors, not warnings", () => {
  assert.throws(
    () =>
      parseSpec(`version: 1
app: a
command: run
timout: 300
`),
    (error) => error instanceof SpecError && /unknown key "timout"/.test(error.message)
  )
})

test("version must be 1", () => {
  assert.throws(
    () => parseSpec(`version: 2\napp: a\ncommand: run\n`),
    (error) => error instanceof SpecError && /"version" must be 1/.test(error.message)
  )
})

test("a fixture device directory must stay under /sdcard", () => {
  assert.throws(
    () =>
      parseSpec(`version: 1
app: a
command: run
fixtures:
  - local: x
    device: /data/local/tmp
`),
    (error) => error instanceof SpecError && /absolute directory under \/sdcard/.test(error.message)
  )
})

test("missing app is reported", () => {
  assert.throws(
    () => parseSpec(`version: 1\ncommand: run\n`),
    (error) => error instanceof SpecError && /"app" is required/.test(error.message)
  )
})

test("specText round-trips", () => {
  const source = parseSpec(`version: 1
app: build/app.apk
profile: android-14-phone
command: [mvn, test]
report: target/junit.xml
timeout: 900
fixtures:
  - local: a.png
    device: /sdcard/Pictures
`)
  const again = parseSpec(specText(source))
  assert.deepEqual(again, source)
})

test("detects a Maven project", () => {
  const root = dir()
  writeFileSync(join(root, "pom.xml"), "<project/>")
  const detected = detectProject(root)
  assert.equal(detected.stack, "maven")
  assert.deepEqual(detected.command, ["mvn", "test"])
})

test("detects a WebdriverIO project and its config", () => {
  const root = dir()
  writeFileSync(
    join(root, "package.json"),
    JSON.stringify({ devDependencies: { webdriverio: "^9" } })
  )
  writeFileSync(join(root, "wdio.conf.mjs"), "export const config = {}")
  const detected = detectProject(root)
  assert.equal(detected.stack, "node")
  assert.deepEqual(detected.command, ["npx", "wdio", "run", "wdio.conf.mjs"])
})

test("detects a built APK in a Gradle module", () => {
  const root = dir()
  const debug = join(root, "app", "build", "outputs", "apk", "debug")
  mkdirSync(debug, { recursive: true })
  writeFileSync(join(debug, "app-debug.apk"), "apk")
  writeFileSync(join(root, "settings.gradle.kts"), 'include(":app")')
  writeFileSync(join(root, "app", "build.gradle.kts"), 'plugins { id("com.android.application") }')
  const detected = detectProject(root)
  assert.equal(detected.app, join("app", "build", "outputs", "apk", "debug", "app-debug.apk"))
})

test("a duration is seconds, or a number with s, m or h", () => {
  for (const [raw, seconds] of [
    ["600", 600],
    ["600s", 600],
    ["10m", 600],
    ["1h", 3600],
    [" 90 ", 90],
    ["2M", 120],
  ]) {
    assert.equal(parseSeconds(raw), seconds, raw)
  }
})

test("anything else is refused instead of becoming NaN", () => {
  for (const raw of ["", "0", "-5", "1.5", "10 m", "1m30s", "ten", "10d", "NaN", "Infinity", "1e3", undefined, null]) {
    assert.equal(parseSeconds(raw), null, String(raw))
  }
})

function gradleApp(root) {
  writeFileSync(join(root, "gradlew"), "#!/bin/sh")
  mkdirSync(join(root, "app"), { recursive: true })
  writeFileSync(join(root, "settings.gradle.kts"), 'include(":app")')
  writeFileSync(join(root, "app", "build.gradle.kts"), 'plugins { id("com.android.application") }')
}

test("a Gradle app gets a built APK and the smoke test, not ./gradlew test", () => {
  const root = dir()
  gradleApp(root)
  const detected = detectProject(root)
  assert.equal(detected.stack, "gradle")
  // ./gradlew test runs JVM unit tests on the CI runner and never touches the
  // device; the smoke test opens the app on it and checks it stays up.
  assert.equal(detected.command, null)
  assert.equal(detected.smoke, 30)
  assert.deepEqual(detected.build, { task: ":app:assembleDebug", jdk: 17 })
  assert.equal(detected.app, join("app", "build", "outputs", "apk", "debug", "app-debug.apk"))
})

test("a nested Gradle module builds by its Gradle path", () => {
  const root = dir()
  mkdirSync(join(root, "apps", "phone"), { recursive: true })
  writeFileSync(join(root, "gradlew"), "#!/bin/sh")
  writeFileSync(join(root, "settings.gradle"), "include ':apps:phone'\ninclude(':apps:phone')")
  writeFileSync(join(root, "apps", "phone", "build.gradle"), "apply plugin: 'com.android.application'")
  const detected = detectProject(root)
  assert.deepEqual(detected.build, { task: ":apps:phone:assembleDebug", jdk: 17 })
  assert.equal(
    detected.app,
    join("apps", "phone", "build", "outputs", "apk", "debug", "phone-debug.apk")
  )
})

test("a spec may run the smoke test instead of a command", () => {
  const spec = parseSpec(`version: 1
app: app/build/outputs/apk/debug/app-debug.apk
smoke: 30
`)
  assert.deepEqual(spec.command, [])
  assert.equal(spec.smoke, 30)
  assert.deepEqual(parseSpec(specText(spec)), spec)
  assert.throws(() => parseSpec("version: 1\napp: a.apk\n"), /"command" is required/)
  assert.throws(() => parseSpec("version: 1\napp: a.apk\nsmoke: 5\n"), /"smoke"/)
  assert.throws(
    () => parseSpec("version: 1\napp: a.apk\ncommand: mvn test\nsmoke: 30\n"),
    /either/
  )
})

test("the Gradle workflow matches the shared template byte for byte", () => {
  // The console renders the same file (apps/app/lib/ci-files.ts); both repos
  // pin it to an identical fixture so the two cannot drift.
  const golden = readFileSync(new URL("./fixtures/workflow-gradle.yml", import.meta.url), "utf8")
  assert.equal(
    workflowText({ build: { task: ":app:assembleDebug", jdk: 17 }, version: "0.0.0" }),
    golden
  )
})

test("every generated workflow cancels a superseded run of the same pull request", () => {
  for (const setup of [[], [{ uses: "actions/setup-node@v4", with: { "node-version": "22" } }]]) {
    const yaml = workflowText({ setup, version: "1.2.3" })
    assert.match(
      yaml,
      /\nconcurrency:\n {2}group: spawndroid-\$\{\{ github\.event\.pull_request\.number \|\| github\.ref \}\}\n {2}cancel-in-progress: true\n/
    )
    assert.match(yaml, /uses: spawndroid\/cli@v1\.2\.3/)
  }
})

test("--wait-for-runner defaults to 600s on GitHub Actions, 0 elsewhere", () => {
  assert.equal(waitForRunnerSeconds(undefined, {}), 0)
  assert.equal(waitForRunnerSeconds(undefined, { GITHUB_ACTIONS: "true" }), 600)
  assert.equal(waitForRunnerSeconds("0", { GITHUB_ACTIONS: "true" }), 0)
  assert.equal(waitForRunnerSeconds(undefined, { GITHUB_ACTIONS: "true", SPAWNDROID_WAIT_FOR_RUNNER: "45" }), 45)
  // The Action passes an empty input through: still the CI default.
  assert.equal(waitForRunnerSeconds(undefined, { GITHUB_ACTIONS: "true", SPAWNDROID_WAIT_FOR_RUNNER: "" }), 600)
  assert.ok(Number.isNaN(waitForRunnerSeconds("soon", {})))
})

function gradleProject(settingsFile, settings, modules) {
  const root = dir()
  writeFileSync(join(root, "gradlew"), "#!/bin/sh")
  writeFileSync(join(root, settingsFile), settings)
  for (const [path, source] of Object.entries(modules)) {
    mkdirSync(join(root, path), { recursive: true })
    writeFileSync(join(root, path, "build.gradle.kts"), source)
  }
  return root
}

test("finds a KMP androidApp module by its plugin, not by the name app", () => {
  const root = gradleProject(
    "settings.gradle.kts",
    'include(":androidApp", ":shared")\n',
    {
      androidApp: "plugins {\n  alias(libs.plugins.android.application)\n}",
      shared: "plugins {\n  alias(libs.plugins.kotlinMultiplatform)\n  alias(libs.plugins.android.library)\n}",
    }
  )
  const detected = detectProject(root)
  assert.deepEqual(detected.build, { task: ":androidApp:assembleDebug", jdk: 17 })
  assert.equal(
    detected.app,
    join("androidApp", "build", "outputs", "apk", "debug", "androidApp-debug.apk")
  )
})

test("reads Groovy include lines without parentheses", () => {
  const root = gradleProject("settings.gradle", "include ':mobile', ':core'\n", {
    mobile: "apply plugin: 'com.android.application'",
    core: "apply plugin: 'com.android.library'",
  })
  assert.deepEqual(detectProject(root).build, { task: ":mobile:assembleDebug", jdk: 17 })
})

test("several app modules: :app when it is one of them", () => {
  const root = gradleProject("settings.gradle.kts", 'include(":app")\ninclude(":wear")\n', {
    app: 'plugins { id("com.android.application") }',
    wear: 'plugins { id("com.android.application") }',
  })
  assert.deepEqual(detectProject(root).build, { task: ":app:assembleDebug", jdk: 17 })
})

test("several app modules and no :app: build them all, ask which APK", () => {
  const root = gradleProject("settings.gradle.kts", 'include(":phone", ":tv")\n', {
    phone: 'plugins { id("com.android.application") }',
    tv: 'plugins { id("com.android.application") }',
  })
  const detected = detectProject(root)
  assert.deepEqual(detected.build, { task: "assembleDebug", jdk: 17 })
  assert.equal(detected.app, null)
  assert.match(detected.appNote, /:phone, :tv/)
})

test("a commented-out include is not a module", () => {
  const root = gradleProject(
    "settings.gradle.kts",
    '// include(":old")\ninclude(":app")\n',
    {
      old: 'plugins { id("com.android.application") }',
      app: 'plugins { id("com.android.application") }',
    }
  )
  assert.deepEqual(detectProject(root).build, { task: ":app:assembleDebug", jdk: 17 })
})

test("Gradle detection matches the console's: wrapper, flavors, JDK", () => {
  // No wrapper: `./gradlew` would fail in the workflow, so no build step.
  const bare = gradleProject("settings.gradle.kts", 'include(":app")\n', {
    app: 'plugins { id("com.android.application") }',
  })
  rmSync(join(bare, "gradlew"))
  assert.equal(detectProject(bare).build, null)

  // Flavors move the APK (app-free-debug.apk): build it, ask for the path.
  const flavored = gradleProject("settings.gradle.kts", 'include(":app")\n', {
    app: 'plugins { id("com.android.application") }\nandroid { productFlavors { create("free") {} } }',
  })
  const detected = detectProject(flavored)
  assert.deepEqual(detected.build, { task: ":app:assembleDebug", jdk: 17 })
  assert.equal(detected.app, null)
  assert.match(detected.appNote, /flavors/)

  // The JDK the module targets, never below 17 (AGP 8).
  const jdk21 = gradleProject("settings.gradle.kts", 'include(":app")\n', {
    app: 'plugins { id("com.android.application") }\nkotlin { jvmToolchain(21) }',
  })
  assert.deepEqual(detectProject(jdk21).build, { task: ":app:assembleDebug", jdk: 21 })
})
