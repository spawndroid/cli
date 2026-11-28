/**
 * The built-in smoke test: open the app, keep it open for a while, and fail
 * if it crashes, stops responding or closes.
 *
 * It drives the device through the same WebDriver endpoint a suite uses, so
 * it needs no device access of its own. The verdict on a crash or an ANR is
 * the device's (the console's `fault`), not a guess from the process: an ANR
 * leaves the process alive, and only the device read the log.
 */

import { InfraError } from "./errors.mjs";

const POLL_MS = 2_000;
/** Fault checks are reads of the console; every few polls is enough. */
const FAULT_EVERY = 3;
/** The device confirms a crash about 2 s after the log shows it. */
const SETTLE_MS = 3_000;
/** queryAppState: 0 not installed, 1 not running, 3 background, 4 foreground. */
const RUNNING = new Set([2, 3, 4]);

async function wd(fetchImpl, url, method, body) {
  let response;
  try {
    response = await fetchImpl(url, {
      method,
      headers: { "Content-Type": "application/json" },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
  } catch (error) {
    return { ok: false, message: error?.message ?? "network error" };
  }
  const json = await response.json().catch(() => null);
  if (!response.ok) {
    return { ok: false, message: json?.value?.message ?? `HTTP ${response.status}` };
  }
  return { ok: true, value: json?.value };
}

/** @returns {{ result: "passed" | "failed", closedOnItsOwn: boolean }} */
export async function runSmoke({
  view,
  createView = null,
  sessionId,
  seconds,
  api,
  fetchImpl = globalThis.fetch,
  sleep = (ms) => new Promise((done) => setTimeout(done, ms)),
  now = () => Date.now(),
  log = (...args) => console.error(...args),
}) {
  const hub = String(view.webdriverUrl ?? "").replace(/\/$/, "");
  const pkg = view.app?.package ?? view.package ?? createView?.app?.package ?? null;
  if (!hub || !pkg) throw new InfraError("the device did not report its app", { phase: "smoke" });

  const faulted = async () => (await api.getSession(sessionId).catch(() => null))?.fault ?? null;

  log(`smoke test: opening ${pkg} for ${seconds}s`);
  const created = await wd(fetchImpl, `${hub}/session`, "POST", {
    capabilities: {
      alwaysMatch: {
        platformName: "Android",
        "appium:automationName": "UiAutomator2",
        "appium:udid": view.device?.serial,
        "appium:appPackage": pkg,
        "appium:autoGrantPermissions": true,
        "appium:noReset": true,
        "appium:newCommandTimeout": seconds + 60,
      },
    },
  });
  if (!created.ok) {
    // Appium gives up on an app that dies while it opens: the device's log
    // says whether that was a crash.
    await sleep(SETTLE_MS);
    if (await faulted()) return { result: "failed", closedOnItsOwn: false };
    throw new InfraError(`the app could not be opened: ${created.message}`, {
      code: "APP_LAUNCH_FAILED",
      phase: "smoke",
    });
  }
  const wdId = created.value?.sessionId;
  const end = () => wd(fetchImpl, `${hub}/session/${wdId}`, "DELETE");

  try {
    const deadline = now() + seconds * 1000;
    let polls = 0;
    let misses = 0;
    while (now() < deadline) {
      await sleep(POLL_MS);
      polls += 1;
      const state = await wd(fetchImpl, `${hub}/session/${wdId}/execute/sync`, "POST", {
        script: "mobile: queryAppState",
        args: [{ appId: pkg }],
      });
      if (!state.ok) {
        // One lost answer is the network; three in a row is the device.
        if (++misses >= 3) throw new InfraError(`the device stopped answering: ${state.message}`, { phase: "smoke" });
        continue;
      }
      misses = 0;
      if (!RUNNING.has(state.value)) {
        await sleep(SETTLE_MS);
        const fault = await faulted();
        log(fault ? `smoke test: ${fault.title}` : "smoke test: the app closed");
        return { result: "failed", closedOnItsOwn: !fault };
      }
      if (polls % FAULT_EVERY === 0 && (await faulted())) {
        return { result: "failed", closedOnItsOwn: false };
      }
    }
    await sleep(SETTLE_MS);
    if (await faulted()) return { result: "failed", closedOnItsOwn: false };
    log("smoke test: the app stayed running");
    return { result: "passed", closedOnItsOwn: false };
  } finally {
    await end();
  }
}
