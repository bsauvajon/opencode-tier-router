import { Rpc } from "@opencode/plugin/rpc";

const empty = { type: "object", additionalProperties: false } as const;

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
          fileErrors: { type: "array", items: { type: "string" } },
          optionsIgnored: { type: "boolean" },
        },
        required: ["mode", "routingActive", "lastDecision", "spend", "lastDecisions", "fileErrors", "optionsIgnored"],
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
