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
/**
 * Android declares an ANR only when input waits on a hung main thread for
 * 5 s, and a smoke test sends none. So it taps this long before the end, and
 * keeps watching until WATCH_AFTER_TAP_MS after the taps.
 */
const TAP_BEFORE_END_MS = 8_000;
const WATCH_AFTER_TAP_MS = 7_000;
/** A tap on a hung app must not hold the run up. */
const TAP_TIMEOUT_MS = 10_000;
const KEYCODE_DPAD_CENTER = 23;

async function wd(fetchImpl, url, method, body, timeoutMs = null) {
  let response;
  try {
    response = await fetchImpl(url, {
      method,
      headers: { "Content-Type": "application/json" },
      ...(body ? { body: JSON.stringify(body) } : {}),
      ...(timeoutMs ? { signal: AbortSignal.timeout(timeoutMs) } : {}),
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
        // Taps must reach a hung app, not wait for it to go idle.
        "appium:waitForIdleTimeout": 0,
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
  const session = `${hub}/session/${wdId}`;
  const end = () => wd(fetchImpl, session, "DELETE");
  // Older UiAutomator2 drivers take it only as a setting.
  await wd(fetchImpl, `${session}/appium/settings`, "POST", { settings: { waitForIdleTimeout: 0 } }, TAP_TIMEOUT_MS);

  /** Two taps at the centre of the screen, else one key press; never fails the run. */
  const poke = async () => {
    const rect = await wd(fetchImpl, `${session}/window/rect`, "GET", null, TAP_TIMEOUT_MS);
    const x = Math.round((rect.value?.width ?? 1080) / 2);
    const y = Math.round((rect.value?.height ?? 2400) / 2);
    let sent = 0;
    for (let i = 0; i < 2; i++) {
      const tap = await wd(
        fetchImpl,
        `${session}/actions`,
        "POST",
        {
          actions: [
            {
              type: "pointer",
              id: "finger",
              parameters: { pointerType: "touch" },
              actions: [
                { type: "pointerMove", duration: 0, x, y },
                { type: "pointerDown", button: 0 },
                { type: "pause", duration: 60 },
                { type: "pointerUp", button: 0 },
              ],
            },
          ],
        },
        TAP_TIMEOUT_MS,
      );
      if (tap.ok) sent += 1;
      if (i === 0) await sleep(500);
    }
    if (sent === 0) {
      await wd(
        fetchImpl,
        `${session}/execute/sync`,
        "POST",
        { script: "mobile: pressKey", args: [{ keycode: KEYCODE_DPAD_CENTER }] },
        TAP_TIMEOUT_MS,
      );
    }
    log("smoke test: tapped the app to check it responds");
  };

  try {
    let deadline = now() + seconds * 1000;
    let tapped = false;
    let polls = 0;
    let misses = 0;
    while (now() < deadline) {
      if (!tapped && now() >= deadline - TAP_BEFORE_END_MS) {
        tapped = true;
        await poke();
        deadline = Math.max(deadline, now() + WATCH_AFTER_TAP_MS);
      }
      await sleep(POLL_MS);
      polls += 1;
      const state = await wd(fetchImpl, `${session}/execute/sync`, "POST", {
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
