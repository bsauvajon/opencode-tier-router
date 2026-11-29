import { For, Show } from "solid-js";
import type { Api } from "./api";
import type { Ui } from "@opencode/plugin/gui";

const money = (value: number | undefined): string =>
  `$${(value ?? 0).toFixed(value !== undefined && value < 1 ? 4 : 2)}`;

/** Read-only headline: routing state, last decision, spend. */
export function StatusBlock(props: { api: Api; ui: Ui; t: (key: string) => string }) {
  const status = () => props.api.status();
  const daily = () => status()?.spend.daily ?? [];
  const peak = () => Math.max(0.000001, ...daily().map((day) => day.usd));

  return (
    <props.ui.SettingsSection title={props.t("section.state")}>
      <props.ui.SettingsRow id="state-routing" title={props.t("state.routing")}>
        <Show when={status()} fallback={<span>—</span>}>
          <span>
            {status()!.routingActive ? props.t("state.active") : props.t("state.inactive")} · {status()!.mode}
          </span>
        </Show>
      </props.ui.SettingsRow>
      <props.ui.SettingsRow id="state-last" title={props.t("state.last")} description={props.t("state.last.detail")}>
        <Show when={status()?.lastDecision} fallback={<span>—</span>}>
          <span>
            {status()!.lastDecision!.tier} · {status()!.lastDecision!.model}
            {status()!.lastDecision!.variant ? `#${status()!.lastDecision!.variant}` : ""}
          </span>
        </Show>
      </props.ui.SettingsRow>
      <props.ui.SettingsRow id="state-spend" title={props.t("state.spend")}>
        <span>
          {props.t("state.today")} {money(status()?.spend.todayUsd)} · {props.t("state.month")}{" "}
          {money(status()?.spend.monthUsd)}
        </span>
      </props.ui.SettingsRow>
      <props.ui.SettingsRow id="state-days" title={props.t("state.days")}>
        <div style={{ display: "flex", gap: "4px", "align-items": "flex-end", height: "36px" }}>
          <For each={daily()}>
            {(day) => (
              <div
                title={`${day.day}: ${money(day.usd)}`}
                style={{
                  width: "14px",
                  height: `${Math.max(2, (day.usd / peak()) * 34)}px`,
                  background: "currentColor",
                  opacity: day.usd > 0 ? 0.8 : 0.15,
                  "border-radius": "2px",
                }}
              />
            )}
          </For>
        </div>
      </props.ui.SettingsRow>
      <props.ui.SettingsRow id="state-decisions" title={props.t("state.decisions")}>
        <div style={{ display: "flex", "flex-direction": "column", gap: "2px", "max-height": "180px", overflow: "auto" }}>
          <For each={(status()?.lastDecisions ?? []).slice(0, 10)}>
            {(entry) => (
              <span style={{ "font-variant-numeric": "tabular-nums" }}>
                {entry.at?.slice(11, 19)} · {entry.tier} · {entry.model} · {entry.source}
              </span>
            )}
          </For>
        </div>
      </props.ui.SettingsRow>
    </props.ui.SettingsSection>
  );
}
