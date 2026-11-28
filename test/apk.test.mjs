import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import * as fs from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { resolveApk } from "../src/apk.mjs";

function tree(files) {
  const dir = mkdtempSync(join(tmpdir(), "spawndroid-apk-"));
  for (const file of files) {
    mkdirSync(join(dir, file, ".."), { recursive: true });
    writeFileSync(join(dir, file), "x");
  }
  return dir;
}

test("a plain path that exists", async () => {
  const dir = tree(["app/build/app-debug.apk"]);
  assert.deepEqual(await resolveApk("app/build/app-debug.apk", dir), {
    path: join(dir, "app/build/app-debug.apk"),
  });
});

test("a plain path that does not", async () => {
  assert.equal((await resolveApk("missing.apk", tree([]))).error, "NO_APK");
});

test("a glob with exactly one APK", { skip: typeof fs.glob !== "function" }, async () => {
  const dir = tree(["out/a/app-debug.apk", "out/a/mapping.txt"]);
  assert.deepEqual(await resolveApk("out/**/*.apk", dir), { path: join(dir, "out/a/app-debug.apk") });
});

test("a glob with several APKs names the problem", { skip: typeof fs.glob !== "function" }, async () => {
  const dir = tree(["out/arm64.apk", "out/x86.apk"]);
  assert.equal((await resolveApk("out/*.apk", dir)).error, "SEVERAL_APKS");
});

test("a glob with none", { skip: typeof fs.glob !== "function" }, async () => {
  assert.equal((await resolveApk("out/*.apk", tree(["out/readme.md"]))).error, "NO_APK");
});
