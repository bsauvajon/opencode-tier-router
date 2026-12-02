import { Rpc } from "@opencode/plugin/rpc";

const empty = { type: "object", additionalProperties: false } as const;
const appliedTier = {
  type: "object",
  properties: { name: { type: "string" }, providerID: { type: "string" }, model: { type: "string" }, variant: { type: ["string", "null"] } },
  required: ["name", "providerID", "model", "variant"],
  additionalProperties: false,
} as const;

export const TierRouterRpc = Rpc.define({
  id: "tier-router",
  methods: {
    hostIdentity: {
      input: empty,
      output: {
        type: "object",
        properties: { instanceID: { type: "string" } },
        required: ["instanceID"],
        additionalProperties: false,
      },
    },
    getConfig: {
      input: empty,
      output: {
        type: "object",
        properties: {
          config: { type: "object" },
          models: { type: "array", items: { type: "object" } },
          errors: { type: "array", items: { type: "string" } },
          optionsIgnored: { type: "boolean" },
        },
        required: ["config", "models", "errors", "optionsIgnored"],
        additionalProperties: false,
      },
    },
    saveConfig: {
      input: {
        type: "object",
        properties: { config: { type: "object" } },
        required: ["config"],
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: {
          ok: { type: "boolean" },
          errors: { type: "array", items: { type: "string" } },
        },
        required: ["ok", "errors"],
        additionalProperties: false,
      },
    },
    status: {
      input: empty,
      output: {
        type: "object",
        properties: {
          mode: { type: "string" },
          routingActive: { type: "boolean" },
          lastDecision: { type: ["object", "null"] },
          spend: { type: "object" },
          lastDecisions: { type: "array", items: { type: "object" } },
          cascadeStats: { type: "object" },
          fileErrors: { type: "array", items: { type: "string" } },
          optionsIgnored: { type: "boolean" },
        },
        required: ["mode", "routingActive", "lastDecision", "spend", "lastDecisions", "cascadeStats", "fileErrors", "optionsIgnored"],
        additionalProperties: false,
      },
    },
    resetConfig: {
      input: empty,
      output: {
        type: "object",
        properties: {
          ok: { type: "boolean" },
          errors: { type: "array", items: { type: "string" } },
        },
        required: ["ok", "errors"],
        additionalProperties: false,
      },
    },
    probeClassifier: {
      input: empty,
      output: {
        type: "object",
        properties: {
          ok: { type: "boolean" },
          model: { type: "string" },
          latencyMs: { type: "number" },
          error: { type: "string" },
        },
        required: ["ok"],
        additionalProperties: false,
      },
    },
  },
  events: {
    routing: {
      schema: {
        type: "object",
        properties: {
          sessionID: { type: "string" }, turn: { type: "number" },
          status: { type: "string", enum: ["selected", "simulated", "rejected", "error"] },
          from: appliedTier, to: appliedTier, reason: { type: "string" },
        },
        required: ["sessionID", "turn", "status", "to", "reason"],
        additionalProperties: false,
      },
    },
    changed: {
      schema: {
        type: "object",
        properties: { at: { type: "number" } },
        required: ["at"],
        additionalProperties: false,
      },
    },
  },
});
