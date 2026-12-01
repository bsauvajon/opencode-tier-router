import { expect, test } from "bun:test";
import { statSync } from "node:fs";

const BUNDLE = "dist/gui-experimental.cjs";

const newestSourceMtime = (): number => {
  const glob = new Bun.Glob("src/gui/**/*.{ts,tsx}");
  let newest = Math.max(statSync("src/gui.tsx").mtimeMs, statSync("src/rpc.ts").mtimeMs);
  for (const file of glob.scanSync({ cwd: process.cwd() })) {
    const mtime = statSync(file).mtimeMs;
    if (mtime > newest) newest = mtime;
  }
  return newest;
};

test("le bundle GUI est plus récent que ses sources", () => {
  const bundle = statSync(BUNDLE);
  expect(bundle.mtimeMs).toBeGreaterThanOrEqual(newestSourceMtime());
});
