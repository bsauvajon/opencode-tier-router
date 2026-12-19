export interface ToastTier {
  name: string;
  providerID: string;
  model: string;
  variant: string | null;
}

export interface ToastRoutingEvent {
  sessionID: string;
  turn: number;
  status: "selected" | "simulated" | "rejected" | "error";
  from?: ToastTier;
  to: ToastTier;
  reason: string;
}

/**
 * How long an informational routing toast stays on screen. The app default (5
 * seconds) was too short to read a full tier transition.
 */
export const ROUTING_TOAST_DURATION_MS = 15_000;
/** The desktop plugin API expects the duration in seconds. */
export const ROUTING_TOAST_DURATION_S = ROUTING_TOAST_DURATION_MS / 1000;

export interface RoutingToast {
  /** Short headline: tier names only, so a client never truncates it. */
  headline: string;
  /** Models, variants and the reason, shown on the lines under the headline. */
  detail: string;
  /** Whether the event reports a failure. */
  failed: boolean;
}

const describe = (tier: ToastTier): string => `${tier.name} (${tier.model}, variante ${tier.variant ?? "aucune"})`;

/**
 * Splits a routing event into a headline and a detail line. Clients render the
 * headline on one line and truncate it; the detail is what carries the model
 * names, so it must not sit in the headline.
 */
export function routingToast(data: ToastRoutingEvent): RoutingToast {
  const from = data.from;
  const transition = `${from ? `${from.name} → ` : ""}${data.to.name}`;
  const details = `${from ? `${describe(from)} → ` : ""}${describe(data.to)} : ${data.reason}`;
  if (data.status === "error" && data.reason === "selection_ambiguous") {
    return { headline: "Tier Router : état de sélection ambigu après une erreur", detail: "le modèle final est inconnu.", failed: true };
  }
  if (data.status === "selected") return { headline: `Tier Router a sélectionné ${transition}`, detail: details, failed: false };
  if (data.status === "simulated") return { headline: `Simulation : Tier Router aurait sélectionné ${transition}`, detail: details, failed: false };
  return {
    headline: `Tier Router a conservé ${from ? from.name : "le palier courant"}`,
    detail: `${data.status === "rejected" ? "changement refusé" : "erreur"} vers ${describe(data.to)} : ${data.reason}`,
    failed: data.status === "error",
  };
}
