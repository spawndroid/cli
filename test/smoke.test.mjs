import assert from "node:assert/strict";
import { test } from "node:test";

import { runSmoke } from "../src/smoke.mjs";

const WD = "https://stream.example/ci/sess_1/tok/wd/hub";

/**
 * A fake device: `states` is what queryAppState answers on each poll (the
 * last one repeats), `faults` what the console reports on each read.
 */
function device({ states = [4], faults = [null], createFails = false } = {}) {
  const calls = [];
  let poll = 0;
  let read = 0;
  const fetchImpl = async (url, init = {}) => {
    const method = init.method ?? "GET";
    const body = init.body ? JSON.parse(init.body) : null;
    calls.push({ method, url, body });
    const json = (status, value) => new Response(JSON.stringify(value), { status });
    if (method === "POST" && url === `${WD}/session`) {
      if (createFails) return json(500, { value: { error: "session not created", message: "Cannot start the app" } });
      return json(200, { value: { sessionId: "wd1", capabilities: {} } });
    }
    if (method === "POST" && url === `${WD}/session/wd1/execute/sync`) {
      const state = states[Math.min(poll++, states.length - 1)];
      return json(200, { value: state });
    }
    if (method === "DELETE") return json(200, { value: null });
    return json(404, {});
  };
  const api = {
    async getSession() {
      const fault = faults[Math.min(read++, faults.length - 1)];
      return { state: "ready", fault };
    },
  };
  let clock = 0;
  return {
    calls,
    fetchImpl,
    api,
    sleep: async (ms) => {
      clock += ms;
    },
    now: () => clock,
  };
}

const view = {
  webdriverUrl: WD,
  device: { serial: "emulator-5554" },
  package: "com.shop",
};

const run = (d, extra = {}) =>
  runSmoke({
    view,
    sessionId: "sess_1",
    seconds: 30,
    api: d.api,
    fetchImpl: d.fetchImpl,
    sleep: d.sleep,
    now: d.now,
    log: () => {},
    ...extra,
  });

test("an app that stays up for the whole window passes", async () => {
  const d = device();
  const out = await run(d);
  assert.deepEqual(out, { result: "passed", closedOnItsOwn: false });
  const create = d.calls.find((c) => c.url === `${WD}/session`);
  const caps = create.body.capabilities.alwaysMatch;
  assert.equal(caps["appium:appPackage"], "com.shop");
  assert.equal(caps["appium:udid"], "emulator-5554");
  assert.ok(d.calls.some((c) => c.method === "DELETE"), "the WebDriver session is closed");
});

test("going to the background is still running", async () => {
  const out = await run(device({ states: [4, 3, 3] }));
  assert.equal(out.result, "passed");
});

test("a crash fails the run with the device's fault", async () => {
  const fault = { kind: "crash", title: "The app crashed" };
  const out = await run(device({ states: [4, 1], faults: [fault] }));
  assert.equal(out.result, "failed");
  assert.equal(out.closedOnItsOwn, false);
});

test("an ANR fails the run though the process is alive", async () => {
  const fault = { kind: "anr", title: "The app stopped responding" };
  const out = await run(device({ states: [4], faults: [null, fault] }));
  assert.equal(out.result, "failed");
});

test("an app that exits with nothing in the log closed on its own", async () => {
  const out = await run(device({ states: [4, 1] }));
  assert.deepEqual(out, { result: "failed", closedOnItsOwn: true });
});

test("an app that crashes while opening fails on the device's fault", async () => {
  const fault = { kind: "crash", title: "The app crashed" };
  const out = await run(device({ createFails: true, faults: [fault] }));
  assert.equal(out.result, "failed");
});

test("an app that cannot be opened, with no crash, could not run", async () => {
  await assert.rejects(run(device({ createFails: true })), /could not be opened/);
});

test("the smoke test lasts about as long as asked", async () => {
  const d = device();
  await run(d, { seconds: 10 });
  const polls = d.calls.filter((c) => c.url.endsWith("/execute/sync")).length;
  assert.ok(polls >= 4 && polls <= 6, `polled ${polls} times`);
});
