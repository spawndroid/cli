/**
 * `spawndroid schedule`: run a build's smoke check on a timer.
 *
 * The console owns the schedule (cron, timezone, plan limits, warm-pool-only
 * runs); this is a thin client over `/api/v1/schedules`.
 */

import { parseArgs } from "node:util"

import { ApiError } from "./api.mjs"

export const SCHEDULE_HELP = `Usage:
  spawndroid schedule create --name <name> --app <slug>
                             [--daily <HH:MM> | --weekly <day>@<HH:MM> |
                              --hourly <minute> | --every <5|10|15|30> |
                              --cron "<expr>"]
                             [--timezone <IANA zone>] [--smoke <seconds>]
                             [--paused] [--json]
  spawndroid schedule list [--json]
  spawndroid schedule pause <id>
  spawndroid schedule resume <id>
  spawndroid schedule delete <id>

The default is daily at 09:00 UTC running "smoke 60": install the build,
launch it, and fail on any crash or ANR within 60 seconds. Runs start only on
a warm device; when none is free the run is skipped, never queued.`

const DAYS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"]

export class ScheduleUsageError extends Error {}

/** The request body for `schedule create`, from its flags. */
export function createBody(values) {
  if (!values.name) throw new ScheduleUsageError("schedule create requires --name <name>")
  if (!values.app) throw new ScheduleUsageError("schedule create requires --app <slug>")
  const cadences = ["daily", "weekly", "hourly", "every", "cron"].filter(
    (key) => values[key] !== undefined
  )
  if (cadences.length > 1) {
    throw new ScheduleUsageError(`pick one of --${cadences.join(", --")}`)
  }
  const body = { name: values.name, app: values.app }
  if (values.smoke !== undefined) body.command = `smoke ${values.smoke}`
  if (values.timezone) body.timezone = values.timezone
  if (values.paused) body.enabled = false

  if (values.daily !== undefined) {
    Object.assign(body, { frequency: "daily", time: values.daily })
  } else if (values.weekly !== undefined) {
    const match = /^([a-z]{3})[a-z]*@(\d{1,2}:\d{2})$/i.exec(values.weekly)
    const day = match ? DAYS.indexOf(match[1].toLowerCase()) : -1
    if (day < 0) throw new ScheduleUsageError("--weekly takes <day>@<HH:MM>, e.g. mon@09:00")
    Object.assign(body, { frequency: "weekly", dayOfWeek: day, time: match[2] })
  } else if (values.hourly !== undefined) {
    const minute = Number(values.hourly.replace(/^:/, ""))
    if (!Number.isInteger(minute) || minute < 0 || minute > 59) {
      throw new ScheduleUsageError("--hourly takes the minute past the hour, 0 to 59")
    }
    Object.assign(body, { frequency: "hourly", time: `00:${String(minute).padStart(2, "0")}` })
  } else if (values.every !== undefined) {
    const minutes = Number(values.every.replace(/m$/, ""))
    Object.assign(body, { frequency: "interval", intervalMinutes: minutes })
  } else if (values.cron !== undefined) {
    Object.assign(body, { frequency: "cron", cron: values.cron })
  }
  return body
}

function relative(iso, now = Date.now()) {
  if (!iso) return "—"
  const minutes = Math.round((Date.parse(iso) - now) / 60_000)
  const abs = Math.abs(minutes)
  const text =
    abs < 60 ? `${abs}m` : abs < 1440 ? `${Math.round(abs / 60)}h` : `${Math.round(abs / 1440)}d`
  return minutes >= 0 ? `in ${text}` : `${text} ago`
}

function state(schedule) {
  if (!schedule.enabled) return "paused"
  if (schedule.lastRunStatus === "running") return "running"
  if (schedule.consecutiveFailures > 0) return "failing"
  if (schedule.lastRunStatus === "passed") return "passing"
  return "scheduled"
}

/** Compact rows: id, name, app, state, cadence, next run. */
export function formatList(schedules, now = Date.now()) {
  if (schedules.length === 0) return "No schedules. Create one with `spawndroid schedule create`."
  const rows = [
    ["ID", "NAME", "APP", "STATE", "CADENCE", "NEXT"],
    ...schedules.map((item) => [
      item.id,
      item.name,
      item.app.slug,
      state(item),
      `${item.cadence} ${item.timezone}`,
      item.enabled ? relative(item.nextRunAt, now) : "—",
    ]),
  ]
  const widths = rows[0].map((_, column) => Math.max(...rows.map((row) => row[column].length)))
  return rows
    .map((row) => row.map((cell, column) => cell.padEnd(widths[column])).join("  ").trimEnd())
    .join("\n")
}

/**
 * Run `spawndroid schedule <sub>`. Returns the exit code; `out`/`err` are
 * injectable for tests.
 */
export async function runSchedule(argv, { api, consoleUrl, out = console.log, err = console.error }) {
  const [sub, ...rest] = argv
  let parsed
  try {
    parsed = parseArgs({
      args: rest,
      allowPositionals: true,
      options: {
        name: { type: "string" },
        app: { type: "string" },
        daily: { type: "string" },
        weekly: { type: "string" },
        hourly: { type: "string" },
        every: { type: "string" },
        cron: { type: "string" },
        timezone: { type: "string" },
        smoke: { type: "string" },
        paused: { type: "boolean" },
        json: { type: "boolean" },
      },
    })
  } catch (error) {
    err(`spawndroid: ${error.message}`)
    return 2
  }
  const { values, positionals } = parsed
  const id = positionals[0]
  const needId = (verb) => {
    if (id) return false
    err(`spawndroid: schedule ${verb} requires a schedule id (see \`spawndroid schedule list\`)`)
    return true
  }

  try {
    switch (sub) {
      case "create": {
        const schedule = await api.createSchedule(createBody(values))
        if (values.json) out(JSON.stringify(schedule, null, 2))
        else {
          out(`created ${schedule.id}: ${schedule.name} · ${schedule.cadence} ${schedule.timezone}`)
          out(`${consoleUrl}/dashboard/schedules/${schedule.id}`)
        }
        return 0
      }
      case "list": {
        const schedules = await api.listSchedules()
        out(values.json ? JSON.stringify(schedules, null, 2) : formatList(schedules))
        return 0
      }
      case "pause":
      case "resume": {
        if (needId(sub)) return 2
        const schedule = await api.updateSchedule(id, { enabled: sub === "resume" })
        out(`${sub === "pause" ? "paused" : "resumed"} ${schedule.id}${
          schedule.enabled ? `, next run ${relative(schedule.nextRunAt)}` : ""
        }`)
        return 0
      }
      case "delete": {
        if (needId(sub)) return 2
        await api.deleteSchedule(id)
        out(`deleted ${id}`)
        return 0
      }
      default:
        err(sub ? `spawndroid: unknown schedule command: ${sub}\n\n${SCHEDULE_HELP}` : SCHEDULE_HELP)
        return sub ? 2 : 0
    }
  } catch (error) {
    if (error instanceof ScheduleUsageError) {
      err(`spawndroid: ${error.message}`)
      return 2
    }
    if (error instanceof ApiError && error.body?.limit) {
      err(`spawndroid: ${error.body.detail ?? error.message}`)
      err(`Upgrade: ${consoleUrl}/dashboard/settings/plans`)
      return 2
    }
    throw error
  }
}
