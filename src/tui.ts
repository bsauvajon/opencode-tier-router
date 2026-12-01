import { Plugin } from "@opencode/plugin/tui";
import { TierRouterRpc } from "./rpc";
import type { AppliedTier, RoutingEvent } from "./types";

export default Plugin.define({
  id: "tier-router",
  setup(context) {
    const seen = new Set<string>();
    const selected = new Map<string, string>();
    const simulated = new Map<string, string>();
    const latest = new Map<string, number>();
    let unsubscribe: (() => void) | undefined;
    let active = true;
    const subscribe = () => {
      unsubscribe?.();
      const client = context.client;
      let current = true;
      const stop = client.rpc(TierRouterRpc).events.on("routing", (event) => {
        if (!active || !current || context.client !== client) return;
        const route = context.ui.router.current();
        const location = context.location ?? context.data.location.default();
        const data = event.data as unknown as RoutingEvent;
        if (route.type !== "session" || route.sessionID !== data.sessionID || event.location.directory !== location.directory || seen.has(event.id) || event.created < (latest.get(data.sessionID) ?? 0)) return;
        seen.add(event.id);
        latest.set(data.sessionID, event.created);
        const identity = (tier: AppliedTier) => JSON.stringify([tier.name, tier.providerID, tier.model, tier.variant]);
        const describe = (tier: AppliedTier) => `${tier.name} (${tier.model}, variante ${tier.variant ?? "aucune"})`;
        if (!data.to || !["selected", "simulated", "rejected", "error"].includes(data.status)) return;
        const to = identity(data.to);
        if ((data.status === "selected" || data.status === "simulated") && data.from && identity(data.from) === to) return;
        if (data.status === "selected") {
          if (selected.get(data.sessionID) === to) return;
          selected.set(data.sessionID, to);
        }
        if (data.status === "simulated") {
          const change = `${data.from ? identity(data.from) : ""}:${to}`;
          if (simulated.get(data.sessionID) === change) return;
          simulated.set(data.sessionID, change);
        }
        const transition = `${data.from ? `${describe(data.from)} → ` : ""}${describe(data.to)}`;
        const message = data.status === "selected" ? `Tier Router a sélectionné ${transition} : ${data.reason}`
          : data.status === "simulated" ? `Simulation : Tier Router aurait sélectionné ${transition} : ${data.reason}`
          : `Tier Router a conservé ${data.from ? describe(data.from) : "le palier courant"} ; ${data.status === "rejected" ? "changement refusé" : "erreur"} vers ${describe(data.to)} : ${data.reason}`;
        context.ui.toast.show({ message, variant: data.status === "error" ? "error" : "info" });
      });
      unsubscribe = () => { current = false; stop(); };
    };
    subscribe();
    const stopConnection = context.data.on("server.connected", subscribe);
    return () => { active = false; stopConnection(); unsubscribe?.(); };
  },
});
