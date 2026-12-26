// The published package must install in someone else's project.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));

test("overrides name exact versions: with bundled dependencies npm cannot resolve a $ reference in a buyer's project", () => {
  for (const [name, version] of Object.entries(pkg.overrides ?? {})) {
    assert.match(version, /^\d+\.\d+\.\d+$/, `${name}: "npm install @aimarket/esim-rails" fails with "Unable to resolve reference"`);
    if (pkg.dependencies[name]) assert.equal(version, pkg.dependencies[name], `${name}: the override and the dependency differ`);
  }
});

test("the standalone checker's archive holds every file it imports: unpacked on its own, it runs", () => {
  const dir = mkdtempSync(join(tmpdir(), "esim-rails-check-test-"));
  try {
    execFileSync(process.execPath, [fileURLToPath(new URL("../scripts/pack-check.mjs", import.meta.url)), dir], { stdio: "pipe" });
    const [archive] = readdirSync(dir).filter((f) => f.endsWith(".tgz"));
    execFileSync("tar", ["xzf", join(dir, archive), "-C", dir]);
    const out = execFileSync(process.execPath, [join(dir, "package/bin/esim-rails-check.mjs"), "--help"], { encoding: "utf8", stdio: "pipe" });
    assert.match(out, /^Usage: esim-rails-check/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
