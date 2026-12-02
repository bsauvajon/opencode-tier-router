import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { build } from "vite";

test("le bundle GUI correspond aux sources", async () => {
  const result = await build({ build: { write: false }, logLevel: "silent" });
  const output = (Array.isArray(result) ? result : [result]).flatMap((item) => "output" in item ? item.output : []);
  const bundle = output.find((item) => item.fileName === "gui-experimental.cjs");
  expect(bundle?.type).toBe("chunk");
  if (!bundle || bundle.type !== "chunk") throw new Error("GUI bundle not generated");
  const hash = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");
  expect(hash(bundle.code)).toBe(hash(readFileSync("dist/gui-experimental.cjs")));
});
