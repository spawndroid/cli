/**
 * The one APK a path or a glob names. A build step can leave several (per
 * ABI or per flavor), and uploading the wrong one would test the wrong app,
 * so anything but exactly one match is an error the comment can name.
 */

import * as fs from "node:fs/promises";
import { resolve } from "node:path";

const GLOB = /[*?[\]{}]/;

export async function resolveApk(pattern, cwd) {
  if (!GLOB.test(pattern)) {
    const path = resolve(cwd, pattern);
    const found = await fs.stat(path).then((s) => s.isFile(), () => false);
    return found
      ? { path }
      : { error: "NO_APK", message: `no APK at ${pattern}` };
  }
  if (typeof fs.glob !== "function") {
    return { error: "NO_APK", message: "a glob for the APK needs Node 22 or newer" };
  }
  const matches = [];
  for await (const match of fs.glob(pattern, { cwd })) {
    if (match.endsWith(".apk")) matches.push(resolve(cwd, match));
  }
  if (matches.length === 1) return { path: matches[0] };
  return matches.length === 0
    ? { error: "NO_APK", message: `no APK matches ${pattern}` }
    : { error: "SEVERAL_APKS", message: `${matches.length} APKs match ${pattern}; point at one` };
}
