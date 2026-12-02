import { For, Show } from "solid-js";
import type { Ui } from "@opencode/plugin/gui";
import type { TaskKind } from "../types";
import type { Api } from "./api";

const KNOWN_CLASSIFIERS = ["opencode-go/jev-1.14", "opencode-go/jev-1.13", "opencode/jev-1.13-free"];
const KINDS: TaskKind[] = ["plan", "implement", "debug", "refactor", "review", "explain", "chat"];

const numberFrom = (text: string): number | undefined => {
  const trimmed = text.trim();
  if (!trimmed) return undefined;
  const value = Number(trimmed);
  return Number.isFinite(value) && value >= 0 ? value : undefined;
};

export function Advanced(props: { api: Api; ui: Ui; t: (key: string) => string }) {
  const config = () => props.api.config();
  const tierNames = () => (config()?.tiers ?? []).map((tier) => tier.name);

  return (
    <>
      <props.ui.SettingsSection
        title={props.t("section.classifier")}
        footer={
          <Show when={props.api.probe()}>
            <span>
              {props.api.probe()!.ok
                ? `${props.t("classifier.probe.ok")} ${props.api.probe()!.latencyMs} ms`
                : `${props.t("classifier.probe.fail")} ${props.api.probe()!.error ?? ""}`}
            </span>
          </Show>
        }
      >
        <props.ui.SettingsRow id="classifier-model" title={props.t("classifier.model")} description={props.t("classifier.model.detail")}>
          <div style={{ display: "flex", gap: "6px", "align-items": "center", "flex-wrap": "wrap" }}>
            <props.ui.Select
              label={props.t("classifier.model")}
              value={KNOWN_CLASSIFIERS.includes(config()?.classifier?.model ?? "") ? config()!.classifier.model : "custom"}
              options={[
                ...KNOWN_CLASSIFIERS.map((model) => ({ value: model, label: model })),
                { value: "custom", label: props.t("classifier.custom") },
              ]}
              onChange={(value) =>
                props.api.patchNested("classifier", {
                  model: value === "custom" ? config()!.classifier.model : value,
                })
              }
            />
            <props.ui.TextInput
              label={props.t("classifier.model")}
              value={config()?.classifier?.model ?? ""}
              onInput={(text) => props.api.patchNested("classifier", { model: text })}
            />
            <props.ui.Button size="small" onClick={() => void props.api.testClassifier()}>
              {props.t("classifier.test")}
            </props.ui.Button>
          </div>
        </props.ui.SettingsRow>
        <props.ui.SettingsRow id="classifier-timeout" title={props.t("classifier.timeout")}>
          <props.ui.TextInput
            label={props.t("classifier.timeout")}
            value={config()?.classifier?.timeoutMs?.toString() ?? ""}
            onInput={(text) => props.api.patchNested("classifier", { timeoutMs: numberFrom(text) ?? 900 })}
          />
        </props.ui.SettingsRow>
        <props.ui.SettingsRow id="classifier-confidence" title={props.t("classifier.confidence")}>
          <props.ui.TextInput
            label={props.t("classifier.confidence")}
            value={config()?.classifier?.confidenceThreshold?.toString() ?? ""}
            onInput={(text) => props.api.patchNested("classifier", { confidenceThreshold: numberFrom(text) ?? 0.34 })}
          />
        </props.ui.SettingsRow>
        <props.ui.SettingsRow id="classifier-minchars" title={props.t("classifier.minchars")}>
          <props.ui.TextInput
            label={props.t("classifier.minchars")}
            value={config()?.classifier?.minPromptChars?.toString() ?? ""}
            onInput={(text) => props.api.patchNested("classifier", { minPromptChars: numberFrom(text) ?? 12 })}
          />
        </props.ui.SettingsRow>
      </props.ui.SettingsSection>

      <props.ui.SettingsSection title={props.t("section.cache")}>
        <props.ui.SettingsRow id="cache-tokens" title={props.t("cache.tokens")}>
          <props.ui.TextInput
            label={props.t("cache.tokens")}
            value={config()?.cache?.minTokens?.toString() ?? ""}
            onInput={(text) => props.api.patchNested("cache", { minTokens: numberFrom(text) ?? 20_000 })}
          />
        </props.ui.SettingsRow>
        <props.ui.SettingsRow id="cache-delta" title={props.t("cache.delta")}>
          <props.ui.TextInput
            label={props.t("cache.delta")}
            value={config()?.cache?.minTierDelta?.toString() ?? ""}
            onInput={(text) => props.api.patchNested("cache", { minTierDelta: numberFrom(text) ?? 1 })}
          />
        </props.ui.SettingsRow>
        <props.ui.SettingsRow id="cache-penalty" title={props.t("cache.penalty")}>
          <props.ui.TextInput
            label={props.t("cache.penalty")}
            value={config()?.cache?.maxPenaltyUsd?.toString() ?? ""}
            onInput={(text) => props.api.patchNested("cache", { maxPenaltyUsd: numberFrom(text) ?? 0.05 })}
          />
        </props.ui.SettingsRow>
        <props.ui.SettingsRow id="downgrade" title={props.t("cache.downgrade")}>
          <props.ui.TextInput
            label={props.t("cache.downgrade")}
            value={config()?.downgradeDelta?.toString() ?? ""}
            onInput={(text) => props.api.patch({ downgradeDelta: numberFrom(text) ?? 1 })}
          />
        </props.ui.SettingsRow>
        <props.ui.SettingsRow id="fallback" title={props.t("cache.fallback")}>
          <props.ui.Select
            label={props.t("cache.fallback")}
            value={config()?.fallbackTier ?? tierNames()[0]}
            options={tierNames().map((name) => ({ value: name, label: name }))}
            onChange={(value) => props.api.patch({ fallbackTier: value })}
          />
        </props.ui.SettingsRow>
      </props.ui.SettingsSection>

      <props.ui.SettingsSection title={props.t("section.kinds")}>
        <For each={KINDS}>
          {(kind) => (
            <props.ui.SettingsRow id={`kind-${kind}`} title={kind}>
              <props.ui.Select
                label={kind}
                value={config()?.kindMinimumTier?.[kind] ?? "none"}
                options={[
                  { value: "none", label: props.t("tiers.none") },
                  ...tierNames().map((name) => ({ value: name, label: name })),
                ]}
                onChange={(value) => {
                  const next = { ...(config()?.kindMinimumTier ?? {}) };
                  if (value === "none") delete next[kind];
                  else next[kind] = value;
                  props.api.patch({ kindMinimumTier: next });
                }}
              />
            </props.ui.SettingsRow>
          )}
        </For>
      </props.ui.SettingsSection>

      <props.ui.SettingsSection title={props.t("section.cascade")} footer={<span>{props.t("cascade.detail")}</span>}>
        <props.ui.SettingsRow id="cascade-mode" title={props.t("cascade.mode")}>
          <props.ui.Select
            label={props.t("cascade.mode")}
            value={config()?.cascade?.mode ?? "off"}
            options={[
              { value: "off", label: props.t("mode.off") },
              { value: "shadow", label: props.t("mode.shadow") },
              { value: "auto", label: props.t("mode.auto") },
            ]}
            onChange={(value) => props.api.patchNested("cascade", { mode: value })}
          />
        </props.ui.SettingsRow>
        <props.ui.SettingsRow id="cascade-target" title={props.t("cascade.target")}>
          <props.ui.Select
            label={props.t("cascade.target")}
            value={config()?.cascade?.targetTier ?? tierNames()[0]}
            options={tierNames().map((name) => ({ value: name, label: name }))}
            onChange={(value) => props.api.patchNested("cascade", { targetTier: value })}
          />
        </props.ui.SettingsRow>
        <props.ui.SettingsRow id="cascade-threshold" title={props.t("cascade.threshold")}>
          <props.ui.TextInput
            label={props.t("cascade.threshold")}
            value={config()?.cascade?.gateThreshold?.toString() ?? ""}
            onInput={(text) => props.api.patchNested("cascade", { gateThreshold: numberFrom(text) ?? 0.5 })}
          />
        </props.ui.SettingsRow>
        <props.ui.SettingsRow id="cascade-gate-timeout" title={props.t("cascade.gateTimeout")}>
          <props.ui.TextInput
            label={props.t("cascade.gateTimeout")}
            value={config()?.cascade?.gateTimeoutMs?.toString() ?? ""}
            onInput={(text) => props.api.patchNested("cascade", { gateTimeoutMs: numberFrom(text) ?? 1_500 })}
          />
        </props.ui.SettingsRow>
        <props.ui.SettingsRow id="cascade-fetch-timeout" title={props.t("cascade.fetchTimeout")}>
          <props.ui.TextInput
            label={props.t("cascade.fetchTimeout")}
            value={config()?.cascade?.fetchTimeoutMs?.toString() ?? ""}
            onInput={(text) => props.api.patchNested("cascade", { fetchTimeoutMs: numberFrom(text) ?? 30_000 })}
          />
        </props.ui.SettingsRow>
      </props.ui.SettingsSection>

      <props.ui.SettingsSection title={props.t("section.advanced")} footer={<span>{props.t("advanced.providers.detail")}</span>}>
        <props.ui.SettingsRow id="providers" title={props.t("advanced.providers")}>
          <span>{(config()?.providers ?? []).join(", ")}</span>
        </props.ui.SettingsRow>
      </props.ui.SettingsSection>
    </>
  );
}
