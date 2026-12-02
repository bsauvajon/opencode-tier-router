import type { RouterConfig } from "./types";

export interface CatalogEntry {
  variants: string[];
}

/**
 * Errors that make routing impossible or misleading. The screen shows them and
 * `saveConfig` refuses a document that produces any.
 */
export function checkTiers(
  config: RouterConfig,
  catalog: Map<string, CatalogEntry>,
  priced: Set<string>,
): string[] {
  const errors: string[] = [];
  for (const tier of config.tiers) {
    const entry = catalog.get(tier.model);
    if (!entry) {
      errors.push(`tier ${tier.name}: model ${tier.model} not in the provider catalog`);
      continue;
    }
    if (tier.variant === null && entry.variants.length > 0) {
      errors.push(`tier ${tier.name}: model ${tier.model} exposes efforts, pick a variant`);
    } else if (tier.variant !== null && !entry.variants.includes(tier.variant)) {
      errors.push(`tier ${tier.name}: model ${tier.model} has no variant ${tier.variant}`);
    }
    if (!priced.has(tier.model) && !tier.usd) {
      errors.push(`tier ${tier.name}: model ${tier.model} has no price and no usd override`);
    }
  }
  if (config.tiers.length < 2) errors.push("at least 2 tiers are required");
  if (config.cascade.mode !== "off" && !config.tiers.some((t) => t.name === config.cascade.targetTier)) {
    errors.push(`cascade.targetTier: tier ${config.cascade.targetTier} not in tiers`);
  }
  return errors;
}
