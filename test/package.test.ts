import { expect, test } from "bun:test";
import { readdirSync, statSync } from "node:fs";

const REQUIRED = [
  "package.json",
  "README.md",
  "LICENSE",
  "index.ts",
  "src/tui.ts",
  "src/rpc.ts",
  "gui/plugin.toml",
  "gui/init.ts",
  "gui/feedback.ts",
  "gui/locales/en.json",
  "gui/locales/fr.json",
];

const EXCLUDED = ["test/", "docs/", "node_modules/", ".github/", "bun.lock", "tsconfig.json"];

async function packedFiles(): Promise<string[]> {
  const proc = Bun.spawn(["npm", "pack", "--dry-run", "--json"], { stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  if (code !== 0) throw new Error(`npm pack a échoué (${code}): ${stderr}`);
  const [result] = JSON.parse(stdout) as [{ files: { path: string }[] }];
  return result.files.map((file) => file.path);
}

test("le paquet npm est publiable", async () => {
  const pkg = await Bun.file("package.json").json();
  expect(pkg.name).toBe("opencode-tier-router");
  expect(pkg.private).toBeUndefined();
  expect(pkg.license).toBe("MIT");
  expect(pkg.publishConfig.access).toBe("public");
  expect(pkg.repository.url).toBe("git+https://github.com/bsauvajon/opencode-tier-router.git");
  expect(pkg.dependencies["@opencode/plugin"]).toBeDefined();
  expect(pkg.dependencies["@opencode/client"]).toBeDefined();
  expect(pkg.dependencies["effect"]).toBeDefined();
  expect(pkg.dependencies["solid-js"]).toBeDefined();
  expect(pkg.exports["./gui-experimental"]).toBe("./gui/plugin.toml");
});

test("le paquet npm contient toutes les parties du plugin", async () => {
  const files = await packedFiles();
  for (const entry of REQUIRED) expect(files).toContain(entry);
  for (const directory of ["src", "gui"]) {
    const sources = readdirSync(directory, { recursive: true })
      .map((entry) => `${directory}/${String(entry)}`)
      .filter((entry) => statSync(entry).isFile());
    for (const source of sources) expect(files).toContain(source);
  }
});

test("le paquet npm n'embarque ni tests, ni docs, ni outillage", async () => {
  const files = await packedFiles();
  for (const file of files) {
    for (const prefix of EXCLUDED) expect(file.startsWith(prefix)).toBe(false);
  }
});
