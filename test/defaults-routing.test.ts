import { expect, test } from "bun:test";
import { DEFAULT_FALLBACK_TIER, DEFAULT_KIND_MINIMUM, DEFAULT_TIERS } from "../src/config";
import { estimateStepCost, toTierInfos } from "../src/policy";
import { createRouter } from "../src/router";
import { fakeDeps } from "./helpers";

const shipped = () =>
  fakeDeps({
    jev: null,
    tiers: DEFAULT_TIERS,
    floors: DEFAULT_KIND_MINIMUM,
    fallbackTier: DEFAULT_FALLBACK_TIER,
  });

const auto = (sessionID: string) => ({
  sessionID,
  kind: "primary",
  model: { providerID: "opencode-go", id: "auto" } as { providerID: string; id: string; variant?: string },
});

test("la table livrée sert le palier quick sur auto sans décision", async () => {
  const event = auto("ses_defaults_quick");
  await createRouter(shipped()).onModelResolve(event as any);
  expect(event.model).toEqual({ providerID: "opencode-go", id: "beam-contributor", variant: "low" });
});

test("la table livrée sert le palier max forcé", async () => {
  const deps = shipped();
  const router = createRouter(deps);
  await router.setForced("ses_defaults_max", "max");
  const event = auto("ses_defaults_max");
  await router.onModelResolve(event as any);
  expect(event.model).toEqual({ providerID: "opencode-go", id: "kimi-k3.1-pro", variant: "max" });
});

test("un palier gratuit garde une entrée et un coût nul", () => {
  const infos = toTierInfos(DEFAULT_TIERS, new Map(DEFAULT_TIERS.map((tier) => [
    tier.model,
    { price: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, context: 1_000_000, output: 131_072 },
  ])));
  expect(infos).toHaveLength(DEFAULT_TIERS.length);
  expect(estimateStepCost({ input: 1000, output: 1000 }, infos[0].price)).toBe(0);
  expect(Number.isNaN(estimateStepCost({ output: 1000 }, infos[0].price))).toBe(false);
});
