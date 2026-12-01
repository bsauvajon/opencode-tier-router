import { Show } from "solid-js";
import type { Ui } from "@opencode/plugin/gui";
import type { Api } from "./api";
import type { FeedbackMode } from "../types";

const numberFrom = (text: string): number | undefined => {
  const trimmed = text.trim();
  if (!trimmed) return undefined;
  const value = Number(trimmed);
  return Number.isFinite(value) && value >= 0 ? value : undefined;
};

export function ModeBudget(props: { api: Api; ui: Ui; t: (key: string) => string }) {
  const config = () => props.api.config();

  return (
    <>
      <props.ui.SettingsSection title={props.t("section.mode")}>
        <props.ui.SettingsRow id="mode" title={props.t("mode.title")} description={props.t("mode.detail")}>
          <props.ui.Select
            label={props.t("mode.title")}
            value={config()?.mode ?? "auto"}
            options={[
              { value: "auto", label: props.t("mode.auto") },
              { value: "shadow", label: props.t("mode.shadow") },
              { value: "off", label: props.t("mode.off") },
            ]}
            onChange={(value) => props.api.patch({ mode: value as "auto" | "shadow" | "off" })}
          />
        </props.ui.SettingsRow>
        <props.ui.SettingsRow id="feedback" title={props.t("feedback.title")}>
          <props.ui.Select
            label={props.t("feedback.title")}
            value={config()?.feedback ?? "information"}
            options={[
              { value: "information", label: props.t("feedback.information") },
              { value: "confirmation", label: props.t("feedback.confirmation") },
            ]}
            onChange={(value) => props.api.patch({ feedback: value as FeedbackMode })}
          />
        </props.ui.SettingsRow>
      </props.ui.SettingsSection>

      <props.ui.SettingsSection title={props.t("section.budget")} footer={<span>{props.t("budget.detail")}</span>}>
        <props.ui.SettingsRow id="budget-day" title={props.t("budget.day")}>
          <props.ui.TextInput
            label={props.t("budget.day")}
            placeholder={props.t("budget.none")}
            value={config()?.budget?.dailyUsd?.toString() ?? ""}
            onInput={(text) => props.api.patchNested("budget", { dailyUsd: numberFrom(text) })}
          />
        </props.ui.SettingsRow>
        <props.ui.SettingsRow id="budget-month" title={props.t("budget.month")}>
          <props.ui.TextInput
            label={props.t("budget.month")}
            placeholder={props.t("budget.none")}
            value={config()?.budget?.monthlyUsd?.toString() ?? ""}
            onInput={(text) => props.api.patchNested("budget", { monthlyUsd: numberFrom(text) })}
          />
        </props.ui.SettingsRow>
        <props.ui.SettingsRow id="budget-soft" title={props.t("budget.soft")}>
          <props.ui.TextInput
            label={props.t("budget.soft")}
            value={config()?.budget?.softRatio?.toString() ?? ""}
            onInput={(text) => props.api.patchNested("budget", { softRatio: numberFrom(text) ?? 0.7 })}
          />
        </props.ui.SettingsRow>
        <props.ui.SettingsRow id="budget-hard" title={props.t("budget.hard")}>
          <props.ui.TextInput
            label={props.t("budget.hard")}
            value={config()?.budget?.hardRatio?.toString() ?? ""}
            onInput={(text) => props.api.patchNested("budget", { hardRatio: numberFrom(text) ?? 0.9 })}
          />
        </props.ui.SettingsRow>
      </props.ui.SettingsSection>
    </>
  );
}
