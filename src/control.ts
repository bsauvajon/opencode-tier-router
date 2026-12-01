import type { Router, RouterStatus } from "./router";
import type { RouterConfig } from "./types";

export function formatStatus(status: RouterStatus): string {
  if (status.unavailable) return `tier-router: selected tier unavailable in configuration: ${status.tier.name} (${status.tier.model}${status.tier.variant ? `#${status.tier.variant}` : ""})`;
  const parts = [
    `tier: ${status.tier.name} (${status.tier.model}${status.tier.variant ? `#${status.tier.variant}` : ""})`,
    `mode: ${status.mode}`,
  ];
  if (status.wouldTier) parts.push(`would: ${status.wouldTier.name}`);
  parts.push(`today: $${status.spend.todayUsd.toFixed(2)}`);
  parts.push(`month: $${status.spend.monthUsd.toFixed(2)}`);
  return parts.join(" · ");
}

export interface ControlDeps {
  router: Router;
  config: RouterConfig;
  notify: (sessionID: string, text: string) => Promise<void>;
}

export interface Control {
  command: {
    name: string;
    description: string;
    execute: (input: { sessionID: string; prompt: { text: string } }) => Promise<void>;
  };
  tool: {
    name: string;
    description: string;
    input: unknown;
    execute: (
      input: { tier: string | null },
      context: { sessionID: string },
    ) => Promise<{ content: string }>;
  };
}

export function createControl(deps: ControlDeps): Control {
  const known = () => deps.router.tiers().map((info) => info.tier.name);

  return {
    command: {
      name: "tier-router",
      description: "Show the active routing tier, mode and spend; /tier-router last shows the last decision",
      async execute({ sessionID }) {
        const status = deps.router.status(sessionID);
        const text = status ? formatStatus(status) : "tier-router: no routing status available in this session";
        await deps.notify(sessionID, text);
      },
    },
    tool: {
      name: "tier_router",
      description:
        "Force this session onto a routing tier, or release the override with null. The daily hard budget can still lower it.",
      input: {
        type: "object",
        properties: {
          tier: {
            type: ["string", "null"],
            description: `Tier name, one of: ${known().join(", ")}; null releases the override`,
          },
        },
        required: ["tier"],
        additionalProperties: false,
      },
      async execute({ tier }, context) {
        if (tier === null) {
          await deps.router.setForced(context.sessionID, null);
          return { content: "tier override released" };
        }
        if (!known().includes(tier)) {
          throw new Error(`tier-router: unknown tier ${tier}; known tiers: ${known().join(", ")}`);
        }
        await deps.router.setForced(context.sessionID, tier);
        return { content: `tier override requested: ${tier} for this session` };
      },
    },
  };
}
