import { expect, test } from "bun:test";
import { registerAlias } from "../src/alias";

test("ajoute un modèle auto qui hérite des limites du modèle source", async () => {
  const calls: Array<[string, string, (m: any) => void]> = [];
  const ctx = {
    model: {
      transform: async (cb: any) => {
        cb({
          get: (p: string, m: string) => ({
            id: m,
            providerID: p,
            limit: { context: 1_000_000, output: 131_072 },
            capabilities: { tools: true, input: ["text", "image"], output: ["text"] },
            variants: [{ id: "low" }],
          }),
          update: (p: string, m: string, f: any) => calls.push([p, m, f]),
        });
      },
    },
  };
  await registerAlias(ctx as any, {
    providers: ["opencode-go"],
    aliasID: "auto",
    sourceModelID: "glm-5.3-flash",
  });
  expect(calls).toHaveLength(1);
  expect(calls[0][0]).toBe("opencode-go");
  expect(calls[0][1]).toBe("auto");
  const model: any = {};
  calls[0][2](model);
  expect(model.name).toBe("Auto (tier router)");
  expect(model.limit).toEqual({ context: 1_000_000, output: 131_072 });
  expect(model.capabilities.input).toEqual(["text"]);
});

test("refuse un provider dont le modèle source est absent", async () => {
  const ctx = {
    model: {
      transform: async (cb: any) => {
        cb({ get: () => undefined, update: () => {} });
      },
    },
  };
  await expect(
    registerAlias(ctx as any, { providers: ["nope"], aliasID: "auto", sourceModelID: "x" }),
  ).rejects.toThrow(/tier-router: source model nope\/x not found in nope/);
});
