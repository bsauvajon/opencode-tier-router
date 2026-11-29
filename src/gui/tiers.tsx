import { For, Show } from "solid-js";
import type { Ui } from "@opencode/plugin/gui";
import type { Tier } from "../types";
import type { Api } from "./api";

const move = (tiers: Tier[], from: number, to: number): Tier[] => {
  if (to < 0 || to >= tiers.length) return tiers;
  const copy = [...tiers];
  const [item] = copy.splice(from, 1);
  copy.splice(to, 0, item);
  return copy;
};

export function tierProblems(
  tiers: Tier[],
  variantsOf: (model: string) => string[],
  t: (key: string) => string,
): string[] {
  const errors: string[] = [];
  if (tiers.length < 2) errors.push(t("tiers.error.count"));
  const names = new Set<string>();
  for (const tier of tiers) {
    if (names.has(tier.name)) errors.push(`${t("tiers.error.duplicate")}: ${tier.name}`);
    names.add(tier.name);
    if (!tier.model) errors.push(`${t("tiers.error.model")}: ${tier.name || "?"}`);
    const variants = variantsOf(tier.model);
    if (tier.variant !== null && variants.length > 0 && !variants.includes(tier.variant)) {
      errors.push(`${t("tiers.error.variant")}: ${tier.name}`);
    }
  }
  return errors;
}

export function TiersEditor(props: { api: Api; ui: Ui; t: (key: string) => string }) {
  const tiers = () => props.api.config()?.tiers ?? [];
  const models = () => props.api.models();

  const variantsOf = (model: string): string[] =>
    models().find((option) => option.model === model)?.variants ?? [];

  const setTiers = (next: Tier[]): void => props.api.patch({ tiers: next });

  const update = (index: number, patch: Partial<Tier>): void => {
    setTiers(tiers().map((tier, i) => (i === index ? { ...tier, ...patch } : tier)));
  };

  const problems = () => tierProblems(tiers(), variantsOf, props.t);

  return (
    <props.ui.SettingsSection
      title={props.t("section.tiers")}
      footer={
        <div style={{ display: "flex", "flex-direction": "column", gap: "4px" }}>
          <Show when={problems().length > 0}>
            <span style={{ color: "var(--color-danger, #d14343)" }}>{problems().join(" · ")}</span>
          </Show>
          <props.ui.Button
            size="small"
            onClick={() => setTiers([...tiers(), { name: `tier-${tiers().length + 1}`, model: models()[0]?.model ?? "", variant: null }])}
          >
            {props.t("tiers.add")}
          </props.ui.Button>
        </div>
      }
    >
      <For each={tiers()}>
        {(tier, index) => (
          <props.ui.SettingsRow
            id={`tier-${index()}`}
            title={
              <span>
                {index() + 1}. {tier.name || "?"}
              </span>
            }
            description={`${tier.model}${tier.variant ? `#${tier.variant}` : ""}`}
          >
            <div style={{ display: "flex", gap: "6px", "align-items": "center", "flex-wrap": "wrap" }}>
              <props.ui.TextInput
                label={props.t("tiers.name")}
                value={tier.name}
                onInput={(text) => update(index(), { name: text })}
              />
              <props.ui.Select
                label={props.t("tiers.model")}
                value={tier.model}
                options={models().map((option) => ({ value: option.model, label: option.model }))}
                onChange={(value) => update(index(), { model: value, variant: variantsOf(value)[0] ?? null })}
              />
              <props.ui.Select
                label={props.t("tiers.variant")}
                value={tier.variant ?? "none"}
                options={
                  variantsOf(tier.model).length === 0
                    ? [{ value: "none", label: props.t("tiers.none") }]
                    : variantsOf(tier.model).map((variant) => ({ value: variant, label: variant }))
                }
                onChange={(value) => update(index(), { variant: value === "none" ? null : value })}
              />
              <props.ui.Button
                size="small"
                variant="ghost"
                disabled={index() === 0}
                onClick={() => setTiers(move(tiers(), index(), index() - 1))}
              >
                ↑
              </props.ui.Button>
              <props.ui.Button
                size="small"
                variant="ghost"
                disabled={index() === tiers().length - 1}
                onClick={() => setTiers(move(tiers(), index(), index() + 1))}
              >
                ↓
              </props.ui.Button>
              <props.ui.IconButton
                icon="trash"
                label={props.t("tiers.remove")}
                onClick={() => setTiers(tiers().filter((_, i) => i !== index()))}
              />
            </div>
          </props.ui.SettingsRow>
        )}
      </For>
    </props.ui.SettingsSection>
  );
}
