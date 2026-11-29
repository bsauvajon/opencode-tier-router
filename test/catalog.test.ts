import { expect, test } from "bun:test";
import { checkTiers } from "../src/catalog";
import { parseConfigObject } from "../src/config";

const catalog = new Map([
  ["qwen4-max", { variants: ["low", "high", "xhigh"] }],
  ["mimo-v2.6-pro", { variants: [] }],
]);
const prices = new Set(["qwen4-max", "mimo-v2.6-pro"]);

test("refuse un variant null sur un modèle qui expose des efforts", () => {
  const config = parseConfigObject({
    tiers: [
      { name: "a", model: "qwen4-max", variant: null },
      { name: "b", model: "mimo-v2.6-pro", variant: null },
    ],
  });
  const errors = checkTiers(config, catalog, prices);
  expect(errors.join(" ")).toMatch(/variant/);
});

test("accepte variant null quand le modèle n'expose aucun effort", () => {
  const config = parseConfigObject({
    tiers: [
      { name: "a", model: "qwen4-max", variant: "high" },
      { name: "b", model: "mimo-v2.6-pro", variant: null },
    ],
  });
  expect(checkTiers(config, catalog, prices)).toEqual([]);
});

test("nomme le palier fautif et réclame au moins deux paliers", () => {
  const config = parseConfigObject({ tiers: [{ name: "solo", model: "nope", variant: null }] });
  const errors = checkTiers(config, catalog, prices);
  expect(errors.some((error) => error.includes("solo"))).toBe(true);
  expect(errors.some((error) => error.includes("2 tiers"))).toBe(true);
});
