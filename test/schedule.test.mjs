import assert from "node:assert/strict"
import { createServer } from "node:http"
import { test } from "node:test"

import { ApiError, createApi } from "../src/api.mjs"
import { createBody, formatList, runSchedule } from "../src/schedule.mjs"

const view = {
  id: "sch_1",
  name: "nightly",
  app: { id: "app_1", slug: "checkout", name: "Checkout" },
  cadence: "Daily at 09:00",
  timezone: "Europe/Berlin",
  enabled: true,
  lastRunStatus: null,
  consecutiveFailures: 0,
  nextRunAt: "2026-12-08T08:00:00.000Z",
}

test("createBody maps each cadence flag to the API's frequency fields", () => {
  assert.deepEqual(createBody({ name: "n", app: "a" }), { name: "n", app: "a" })
  assert.deepEqual(createBody({ name: "n", app: "a", daily: "07:30", timezone: "Europe/Berlin", smoke: "90" }), {
    name: "n",
    app: "a",
    command: "smoke 90",
    timezone: "Europe/Berlin",
    frequency: "daily",
    time: "07:30",
  })
  assert.deepEqual(createBody({ name: "n", app: "a", weekly: "Friday@18:00" }), {
    name: "n",
    app: "a",
    frequency: "weekly",
    dayOfWeek: 5,
    time: "18:00",
  })
  assert.equal(createBody({ name: "n", app: "a", hourly: ":5" }).time, "00:05")
  assert.equal(createBody({ name: "n", app: "a", every: "15m" }).intervalMinutes, 15)
  assert.equal(createBody({ name: "n", app: "a", cron: "0 9 * * 1-5" }).cron, "0 9 * * 1-5")
  assert.equal(createBody({ name: "n", app: "a", paused: true }).enabled, false)
})

test("createBody rejects missing names, two cadences and a bad day", () => {
  assert.throws(() => createBody({ app: "a" }), /--name/)
  assert.throws(() => createBody({ name: "n", app: "a", daily: "09:00", every: "5" }), /pick one/)
  assert.throws(() => createBody({ name: "n", app: "a", weekly: "someday@09:00" }), /--weekly/)
})

test("list prints compact rows", () => {
  const text = formatList([view, { ...view, id: "sch_2", name: "hourly", enabled: false }], Date.parse("2026-12-07T08:00:00.000Z"))
  const lines = text.split("\n")
  assert.match(lines[0], /^ID\s+NAME\s+APP\s+STATE\s+CADENCE\s+NEXT$/)
  assert.match(lines[1], /sch_1\s+nightly\s+checkout\s+scheduled\s+Daily at 09:00 Europe\/Berlin\s+in 1d/)
  assert.match(lines[2], /sch_2\s+hourly\s+checkout\s+paused/)
})

async function consoleServer() {
  const seen = []
  const server = createServer(async (request, response) => {
    const chunks = []
    for await (const chunk of request) chunks.push(chunk)
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : null
    seen.push({ method: request.method, path: request.url, body, auth: request.headers.authorization })
    const send = (status, payload) => {
      response.writeHead(status, { "Content-Type": "application/json" })
      response.end(payload === null ? undefined : JSON.stringify(payload))
    }
    if (request.method === "GET" && request.url === "/api/v1/schedules") return send(200, { schedules: [view] })
    if (request.method === "POST" && request.url === "/api/v1/schedules") {
      if (body.frequency === "hourly") {
        return send(403, { code: "PLAN_SCHEDULE_FREQUENCY_LIMIT", detail: "Hobby supports daily or slower schedules.", limit: "schedule_frequency" })
      }
      return send(201, { schedule: { ...view, name: body.name } })
    }
    if (request.method === "PATCH" && request.url === "/api/v1/schedules/sch_1") {
      return send(200, { schedule: { ...view, enabled: body.enabled } })
    }
    if (request.method === "DELETE" && request.url === "/api/v1/schedules/sch_1") {
      response.writeHead(204)
      return response.end()
    }
    return send(404, { code: "NOT_FOUND", detail: "Schedule not found." })
  })
  await new Promise((done) => server.listen(0, "127.0.0.1", done))
  const baseUrl = `http://127.0.0.1:${server.address().port}`
  return {
    seen,
    api: createApi({ baseUrl, apiKey: "spawn_live_test", serverErrorRetryMs: 0 }),
    close: () => new Promise((done) => server.close(done)),
  }
}

test("create, list, pause, resume and delete call the schedules API", async () => {
  const consoleApi = await consoleServer()
  const out = []
  const io = { api: consoleApi.api, consoleUrl: "https://app.test", out: (line) => out.push(line), err: (line) => out.push(line) }
  try {
    assert.equal(await runSchedule(["create", "--name", "nightly", "--app", "checkout", "--daily", "09:00"], io), 0)
    assert.match(out.at(-1), /https:\/\/app\.test\/dashboard\/schedules\/sch_1/)
    assert.equal(await runSchedule(["list"], io), 0)
    assert.match(out.at(-1), /sch_1/)
    assert.equal(await runSchedule(["pause", "sch_1"], io), 0)
    assert.equal(out.at(-1), "paused sch_1")
    assert.equal(await runSchedule(["resume", "sch_1"], io), 0)
    assert.match(out.at(-1), /^resumed sch_1, next run/)
    assert.equal(await runSchedule(["delete", "sch_1"], io), 0)
    assert.deepEqual(
      consoleApi.seen.map((call) => `${call.method} ${call.path}`),
      [
        "POST /api/v1/schedules",
        "GET /api/v1/schedules",
        "PATCH /api/v1/schedules/sch_1",
        "PATCH /api/v1/schedules/sch_1",
        "DELETE /api/v1/schedules/sch_1",
      ]
    )
    assert.deepEqual(consoleApi.seen[2].body, { enabled: false })
    assert.equal(consoleApi.seen[0].auth, "Bearer spawn_live_test")
  } finally {
    await consoleApi.close()
  }
})

test("a plan limit prints the reason and the upgrade link, exit 2", async () => {
  const consoleApi = await consoleServer()
  const errors = []
  try {
    const code = await runSchedule(["create", "--name", "n", "--app", "checkout", "--hourly", "0"], {
      api: consoleApi.api,
      consoleUrl: "https://app.test",
      out: () => undefined,
      err: (line) => errors.push(line),
    })
    assert.equal(code, 2)
    assert.match(errors[0], /daily or slower/)
    assert.equal(errors[1], "Upgrade: https://app.test/dashboard/settings/plans")
  } finally {
    await consoleApi.close()
  }
})

test("an unknown schedule id surfaces as an API error", async () => {
  const consoleApi = await consoleServer()
  try {
    await assert.rejects(
      runSchedule(["delete", "sch_missing"], { api: consoleApi.api, consoleUrl: "x", out: () => undefined, err: () => undefined }),
      (error) => error instanceof ApiError && error.status === 404
    )
  } finally {
    await consoleApi.close()
  }
})

test("pause without an id is a usage error", async () => {
  const errors = []
  const code = await runSchedule(["pause"], { api: null, consoleUrl: "x", out: () => undefined, err: (line) => errors.push(line) })
  assert.equal(code, 2)
  assert.match(errors[0], /requires a schedule id/)
})
