import assert from "node:assert/strict"
import { spawn, spawnSync } from "node:child_process"
import { createServer } from "node:http"
import { mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"

const CLI = new URL("../src/spawndroid.mjs", import.meta.url).pathname

function run(args, env = {}) {
  return spawnSync(process.execPath, [CLI, ...args], {
    encoding: "utf8",
    env: { ...process.env, SPAWNDROID_API_KEY: "", ...env },
  })
}

test("prints usage", () => {
  const result = run(["--help"])
  assert.equal(result.status, 0)
  assert.match(result.stdout, /spawndroid init/)
})

test("prints the version", () => {
  const result = run(["--version"])
  assert.equal(result.status, 0)
  assert.match(result.stdout, /^spawndroid \d+\.\d+\.\d+/m)
})

test("requires an API key before touching the network", () => {
  const result = run(["report", "sess_1", "--result", "passed"])
  assert.equal(result.status, 2)
  assert.match(result.stderr, /SPAWNDROID_API_KEY is not set/)
})

test("rejects an invalid report result", () => {
  const result = run(["report", "sess_1", "--result", "nope"], {
    SPAWNDROID_API_KEY: "test",
  })
  assert.equal(result.status, 2)
  assert.match(result.stderr, /--result passed\|failed/)
})

test("wait prints only variables the readiness read actually has", async () => {
  const server = createServer((request, response) => {
    response.writeHead(200, { "Content-Type": "application/json" })
    response.end(
      JSON.stringify({
        sessionId: "sess_1",
        state: "ready",
        webdriverUrl: "http://127.0.0.1:9/wd/hub",
        device: { serial: "emulator-5554" },
        // A CI session's readiness read does not carry a package.
        package: null,
      })
    )
  })
  await new Promise((done) => server.listen(0, "127.0.0.1", done))
  try {
    // spawn (not spawnSync): the fake server lives in this process, so a
    // blocking child would deadlock waiting for a response we cannot serve.
    const result = await new Promise((done) => {
      const child = spawn(process.execPath, [CLI, "wait", "sess_1", "--timeout", "5"], {
        env: {
          ...process.env,
          SPAWNDROID_API_KEY: "test",
          SPAWNDROID_URL: `http://127.0.0.1:${server.address().port}`,
        },
      })
      let stdout = ""
      let stderr = ""
      child.stdout.on("data", (chunk) => (stdout += chunk))
      child.stderr.on("data", (chunk) => (stderr += chunk))
      child.on("exit", (status) => done({ status, stdout, stderr }))
    })
    assert.equal(result.status, 0)
    assert.doesNotMatch(result.stdout, /undefined/)
    assert.match(result.stdout, /SPAWNDROID_SESSION_ID=sess_1/)
  } finally {
    await new Promise((done) => server.close(done))
  }
})

test("reports unknown spec keys instead of guessing", () => {
  const dir = mkdtempSync(join(tmpdir(), "spawndroid-cli-"))
  const config = join(dir, "spawndroid.yaml")
  writeFileSync(config, "version: 1\napp: a\ncommand: run\ntimout: 300\n")
  const result = run(["check", "--config", config])
  assert.equal(result.status, 2)
  assert.match(result.stderr, /unknown key "timout"/)
})

// `--timeout 10m` used to become NaN: `Date.now() > NaN` is never true, so the
// wait never ended and the CI job hung until its own limit.
test("--timeout accepts units and fails fast on nonsense", () => {
  for (const args of [
    ["wait", "sess_1", "--timeout", "soon"],
    ["run", "app.apk", "--timeout", "10 minutes"],
    ["init", "--timeout", "0"],
  ]) {
    const result = run(args, { SPAWNDROID_API_KEY: "test" })
    assert.equal(result.status, 2, args.join(" "))
    assert.match(result.stderr, /--timeout must be/, args.join(" "))
  }
})

test("init on a Gradle app writes a smoke spec and a workflow that builds the APK", async () => {
  const { mkdirSync, readFileSync } = await import("node:fs")
  const root = mkdtempSync(join(tmpdir(), "spawndroid-init-"))
  mkdirSync(join(root, "app"), { recursive: true })
  writeFileSync(join(root, "gradlew"), "#!/bin/sh")
  writeFileSync(join(root, "settings.gradle.kts"), 'include(":app")')
  writeFileSync(join(root, "app", "build.gradle.kts"), 'plugins { id("com.android.application") }')
  const result = spawnSync(process.execPath, [CLI, "init"], {
    cwd: root,
    encoding: "utf8",
    input: "",
    env: { ...process.env, SPAWNDROID_API_KEY: "" },
  })
  assert.equal(result.status, 0, result.stderr)
  const spec = readFileSync(join(root, "spawndroid.yaml"), "utf8")
  assert.match(spec, /^smoke: 30$/m)
  assert.doesNotMatch(spec, /gradlew test|command:/)
  const workflow = readFileSync(join(root, ".github", "workflows", "spawndroid.yml"), "utf8")
  assert.match(workflow, /- uses: gradle\/actions\/setup-gradle@v6\n {6}- run: \.\/gradlew :app:assembleDebug\n/)
  assert.match(workflow, /cancel-in-progress: true/)
  assert.doesNotMatch(workflow, /gradlew test/)
})
