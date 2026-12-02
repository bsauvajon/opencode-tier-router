import { createEffect, onCleanup, onMount, Show } from "solid-js";
import { Plugin, SettingsPage } from "@opencode/plugin/gui";
import { TierRouterRpc } from "./rpc";
import { createApi } from "./gui/api";
import { Advanced } from "./gui/advanced";
import { ModeBudget } from "./gui/budget";
import { StatusBlock } from "./gui/status";
import { TiersEditor, tierProblems } from "./gui/tiers";
import type { AppliedTier, RoutingEvent } from "./types";

const en = {
  title: "Tier Router",
  description: "Model and effort routing for the auto model",
  "section.state": "State",
  "state.routing": "Routing",
  "state.active": "active",
  "state.inactive": "inactive",
  "state.last": "Last decision",
  "state.last.detail": "Most recent routed request, across all sessions",
  "state.spend": "Spend",
  "state.today": "Today",
  "state.month": "This month",
  "state.days": "Last days with decisions",
  "state.decisions": "Recent decisions",
  "state.cascade": "Cascade gate",
  "state.cascade.accepted": "accepted",
  "state.cascade.rejected": "would escalate",
  "state.cascade.escalated": "escalated",
  "state.cascade.rate": "Virtual escalation over recent gated steps",
  "state.optionsIgnored":
    "Options in opencode.json were migrated into the config file once and are now ignored; remove them from opencode.json.",
  "section.mode": "Mode",
  "mode.title": "Routing mode",
  "mode.detail": "auto applies decisions, shadow only logs them, off disables routing",
  "mode.auto": "auto",
  "mode.shadow": "shadow",
  "mode.off": "off",
  "feedback.title": "Routing feedback",
  "feedback.information": "Information",
  "feedback.confirmation": "Confirmation",
  "section.budget": "Budget",
  "budget.detail": "Machine-wide caps. Leave a field empty for no cap.",
  "budget.day": "Daily cap (USD)",
  "budget.month": "Monthly cap (USD)",
  "budget.soft": "Soft ratio",
  "budget.hard": "Hard ratio",
  "budget.none": "no cap",
  "section.tiers": "Tiers",
  "tiers.add": "Add tier",
  "tiers.name": "Name",
  "tiers.model": "Model",
  "tiers.variant": "Variant",
  "tiers.none": "none",
  "tiers.up": "Move up",
  "tiers.down": "Move down",
  "tiers.remove": "Remove",
  "tiers.error.count": "at least 2 tiers are required",
  "tiers.error.duplicate": "duplicate name",
  "tiers.error.model": "missing model",
  "tiers.error.variant": "unknown variant",
  "section.classifier": "Classifier",
  "classifier.model": "Decision model",
  "classifier.model.detail": "Decision models are not in the chat catalogue; free text accepts provider/model",
  "classifier.custom": "custom…",
  "classifier.test": "Test",
  "classifier.probe.ok": "answered in",
  "classifier.probe.fail": "failed:",
  "classifier.timeout": "Timeout (ms)",
  "classifier.confidence": "Confidence threshold",
  "classifier.minchars": "Minimum prompt characters",
  "section.cache": "Cache and downgrade",
  "cache.tokens": "Cache guard from (tokens)",
  "cache.delta": "Minimum tier gap",
  "cache.penalty": "Minimum saving (USD)",
  "cache.downgrade": "Downgrade step",
  "cache.fallback": "Fallback tier",
  "section.kinds": "Minimum tier by task kind",
  "section.cascade": "Quality cascade",
  "cascade.detail": "Judges the served draft with Jev; a rejected text-final answer is replayed to the target tier. shadow only journals. Every failure falls back to the draft.",
  "cascade.mode": "Cascade mode",
  "cascade.target": "Escalation target tier",
  "cascade.threshold": "Gate probability threshold",
  "cascade.gateTimeout": "Gate timeout (ms)",
  "cascade.fetchTimeout": "Escalation fetch timeout (ms)",
  "section.advanced": "Advanced",
  "advanced.providers": "Providers",
  "advanced.providers.detail": "Changing providers needs an OpenCode restart; the config file is the only source.",
  save: "Save",
  saving: "Saving…",
  reset: "Reset to defaults",
  unsaved: "Unsaved changes",
};

const fr: typeof en = {
  ...en,
  description: "Routage modèle et effort pour le modèle auto",
  "section.state": "État",
  "state.routing": "Routage",
  "state.active": "actif",
  "state.inactive": "inactif",
  "state.last": "Dernière décision",
  "state.last.detail": "Requête routée la plus récente, toutes sessions confondues",
  "state.spend": "Dépense",
  "state.today": "Aujourd'hui",
  "state.month": "Ce mois",
  "state.days": "Jours avec décisions",
  "state.decisions": "Décisions récentes",
  "state.cascade": "Gate de cascade",
  "state.cascade.accepted": "accepté",
  "state.cascade.rejected": "escaladerait",
  "state.cascade.escalated": "escaladé",
  "state.cascade.rate": "Escalade virtuelle sur les dernières étapes gatées",
  "state.optionsIgnored":
    "Les options d'opencode.json ont été migrées une fois dans le fichier de config et sont désormais ignorées ; supprime-les d'opencode.json.",
  "section.mode": "Mode",
  "mode.title": "Mode de routage",
  "mode.detail": "auto applique, shadow journalise seulement, off désactive",
  "feedback.title": "Retour de routage",
  "feedback.information": "Information",
  "feedback.confirmation": "Confirmation",
  "section.budget": "Budget",
  "budget.detail": "Plafonds machine. Laisser vide = pas de plafond.",
  "budget.day": "Plafond jour (USD)",
  "budget.month": "Plafond mois (USD)",
  "budget.soft": "Ratio soft",
  "budget.hard": "Ratio hard",
  "budget.none": "aucun",
  "section.tiers": "Paliers",
  "tiers.add": "Ajouter un palier",
  "tiers.name": "Nom",
  "tiers.model": "Modèle",
  "tiers.variant": "Variant",
  "tiers.none": "aucun",
  "tiers.up": "Monter",
  "tiers.down": "Descendre",
  "tiers.remove": "Supprimer",
  "tiers.error.count": "au moins 2 paliers sont nécessaires",
  "tiers.error.duplicate": "nom en double",
  "tiers.error.model": "modèle manquant",
  "tiers.error.variant": "variant inconnu",
  "section.classifier": "Classifieur",
  "classifier.model": "Modèle de décision",
  "classifier.model.detail": "Les modèles de décision ne sont pas dans le catalogue chat ; la saisie libre accepte provider/model",
  "classifier.custom": "libre…",
  "classifier.test": "Tester",
  "classifier.probe.ok": "a répondu en",
  "classifier.probe.fail": "échec :",
  "classifier.timeout": "Timeout (ms)",
  "classifier.confidence": "Seuil de confiance",
  "classifier.minchars": "Longueur minimale du prompt",
  "section.cache": "Cache et descente",
  "cache.tokens": "Garde de cache à partir de (tokens)",
  "cache.delta": "Écart minimal de paliers",
  "cache.penalty": "Économie minimale (USD)",
  "cache.downgrade": "Pas de descente",
  "cache.fallback": "Palier de repli",
  "section.kinds": "Palier minimal par nature de tâche",
  "section.cascade": "Cascade qualité",
  "cascade.detail": "Juge le draft servi avec Jev ; une réponse à texte final rejetée est rejouée vers le palier cible. shadow journalise seulement. Tout échec retombe sur le draft.",
  "cascade.mode": "Mode de cascade",
  "cascade.target": "Palier cible d'escalade",
  "cascade.threshold": "Seuil de probabilité de la gate",
  "cascade.gateTimeout": "Timeout de la gate (ms)",
  "cascade.fetchTimeout": "Timeout du fetch d'escalade (ms)",
  "section.advanced": "Avancé",
  "advanced.providers": "Providers",
  "advanced.providers.detail": "Changer de provider demande un redémarrage d'OpenCode ; le fichier de config est la seule source.",
  save: "Enregistrer",
  saving: "Enregistrement…",
  reset: "Réinitialiser aux défauts",
  unsaved: "Modifications non enregistrées",
};

export default Plugin.define({
  i18n: { en, fr },
  setup(ctx) {
    const ui = ctx.ui;
    const api = createApi(ctx);
    const t = (key: string) => ctx.t(key);

    const variantsOf = (model: string): string[] =>
      api.models().find((option) => option.model === model)?.variants ?? [];

    const problems = () =>
      api.config() ? tierProblems(api.config()!.tiers, variantsOf, t) : [];

    if (ctx.app.platform === "desktop") {
      const seen = new Set<string>();
      const selected = new Map<string, string>();
      const simulated = new Map<string, string>();
      createEffect(() => {
        const server = ctx.servers.list().map((id) => ctx.servers.get(id)).find((item) => item?.builtin);
        if (!server?.connected) return;
        const client = ctx.client;
        let current = true;
        const stop = client.rpc(TierRouterRpc).events.on("routing", (event) => {
          if (!current || ctx.client !== client || !server.connected) return;
          const session = ctx.sessions.current();
          const data = event.data as unknown as RoutingEvent;
          if (!session || !session.server.builtin || session.id !== data.sessionID || event.location.directory !== session.location?.directory || seen.has(event.id)) return;
          seen.add(event.id);
          const identity = (tier: AppliedTier) => JSON.stringify([tier.name, tier.providerID, tier.model, tier.variant]);
          const describe = (tier: AppliedTier) => `${tier.name} (${tier.model}, variante ${tier.variant ?? "aucune"})`;
          if (!data.to || !["selected", "simulated", "rejected", "error"].includes(data.status)) return;
          const to = identity(data.to);
          if ((data.status === "selected" || data.status === "simulated") && data.from && identity(data.from) === to) return;
          if (data.status === "selected") {
            if (!data.from && selected.get(data.sessionID) === to) return;
            selected.set(data.sessionID, to);
            simulated.delete(data.sessionID);
          }
          if (data.status === "simulated") {
            const change = JSON.stringify([data.from ? identity(data.from) : null, to]);
            if (simulated.get(data.sessionID) === change) return;
            simulated.set(data.sessionID, change);
          }
          const transition = `${data.from ? `${describe(data.from)} → ` : ""}${describe(data.to)}`;
          const title = data.status === "error" && data.reason === "selection_ambiguous" ? "Tier Router : état de sélection ambigu après une erreur ; le modèle final est inconnu."
            : data.status === "selected" ? `Tier Router a sélectionné ${transition} : ${data.reason}`
            : data.status === "simulated" ? `Simulation : Tier Router aurait sélectionné ${transition} : ${data.reason}`
            : `Tier Router a conservé ${data.from ? describe(data.from) : "le palier courant"} ; ${data.status === "rejected" ? "changement refusé" : "erreur"} vers ${describe(data.to)} : ${data.reason}`;
          ctx.toast.show({ title, variant: data.status === "error" ? "error" : "default" });
        });
        onCleanup(() => { current = false; stop(); });
      });
    }

    onMount(() => {
      void api.refresh().catch(() => undefined);
      let unsubscribe: (() => void) | undefined;
      try {
        unsubscribe = (ctx.client.rpc(TierRouterRpc) as any).events.on("changed", () => {
          void api.refresh();
        });
      } catch {
        /* events are optional; the page still works on open */
      }
      const timer = setInterval(() => {
        void api.refreshStatus().catch(() => undefined);
      }, 15_000);
      onCleanup(() => {
        unsubscribe?.();
        clearInterval(timer);
      });
    });

    ctx.add(SettingsPage, {
      id: "tier-router",
      icon: "server",
      get title() {
        return t("title");
      },
      get entries() {
        return [
          { id: "tier-router", title: t("title"), description: t("description") },
          { id: "mode", title: t("mode.title") },
          { id: "feedback", title: t("feedback.title") },
          { id: "budget-day", title: t("budget.day") },
          { id: "tier-0", title: t("section.tiers") },
          { id: "classifier-model", title: t("classifier.model") },
          { id: "cache-tokens", title: t("cache.tokens") },
          { id: "cascade-mode", title: t("section.cascade") },
          { id: "providers", title: t("advanced.providers") },
        ];
      },
      render: () => (
        <ui.SettingsLayout
          title={t("title")}
          description={t("description")}
          actions={
            <div style={{ display: "flex", gap: "8px", "align-items": "center" }}>
              <Show when={api.dirty()}>
                <span style={{ opacity: 0.7 }}>{t("unsaved")}</span>
              </Show>
              <ui.Button
                size="small"
                variant="neutral"
                disabled={api.busy()}
                onClick={() => void api.resetDefaults()}
              >
                {t("reset")}
              </ui.Button>
              <ui.Button
                size="small"
                variant="contrast"
                disabled={api.busy() || !api.dirty() || problems().length > 0}
                onClick={() => void api.save()}
              >
                {api.busy() ? t("saving") : t("save")}
              </ui.Button>
            </div>
          }
        >
          <Show when={[...(api.error() ? [api.error()!] : []), ...(api.status()?.fileErrors ?? [])].length > 0}>
            <ui.SettingsSection
              footer={
                <ul style={{ margin: "0", "padding-left": "18px" }}>
                  {[...(api.error() ? [api.error()!] : []), ...(api.status()?.fileErrors ?? [])].map((line) => (
                    <li>{line}</li>
                  ))}
                </ul>
              }
            >
              <ui.SettingsRow id="error" title={api.error() ?? api.status()?.fileErrors?.[0] ?? ""}>
                <span />
              </ui.SettingsRow>
            </ui.SettingsSection>
          </Show>
          <Show when={api.status()?.optionsIgnored}>
            <ui.SettingsSection footer={<span>{t("state.optionsIgnored")}</span>}>
              <ui.SettingsRow id="options-ignored" title={t("state.optionsIgnored")}>
                <span />
              </ui.SettingsRow>
            </ui.SettingsSection>
          </Show>

          <StatusBlock api={api} ui={ui} t={t} />
          <ModeBudget api={api} ui={ui} t={t} />
          <TiersEditor api={api} ui={ui} t={t} />
          <Advanced api={api} ui={ui} t={t} />
        </ui.SettingsLayout>
      ),
    });
  },
});
