import type { AppliedTier, StoredSession, StoredTransition } from "./types";

export interface SessionStorage {
  get(key: string, signal?: AbortSignal): Promise<unknown>;
  set(key: string, value: unknown, signal?: AbortSignal): Promise<void>;
}

export interface SessionStateStore {
  load(sessionID: string, signal?: AbortSignal): Promise<StoredSession | undefined>;
  save(sessionID: string, state: StoredSession, signal?: AbortSignal): Promise<void>;
}

const objectWithKeys = (value: unknown, keys: string[]): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value) &&
  Object.keys(value).every((key) => keys.includes(key));
const text = (value: unknown): value is string => typeof value === "string" && value.length > 0;
const count = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0;
const tier = (value: unknown): value is AppliedTier =>
  objectWithKeys(value, ["name", "providerID", "model", "variant"]) &&
  text(value.name) && text(value.providerID) && text(value.model) &&
  (value.variant === null || typeof value.variant === "string");
const transition = (value: unknown): value is StoredTransition =>
  objectWithKeys(value, ["id", "from", "to", "phase", "formID"]) &&
  text(value.id) && tier(value.from) && tier(value.to) &&
  (value.phase === "pending" || value.phase === "applying") &&
  (value.formID === undefined || text(value.formID));

function validated(value: unknown): StoredSession {
  if (!objectWithKeys(value, ["version", "applied", "configRevision", "turn", "forcedTier", "lastRoutedTurn", "transition", "lastRejected", "rejections"]) ||
      !((value.version === 1 && tier(value.applied)) || (value.version === 2 && value.applied === null && value.transition === undefined && value.lastRoutedTurn === undefined)) ||
      !count(value.configRevision) || !count(value.turn) ||
      (value.forcedTier !== undefined && !text(value.forcedTier)) ||
      (value.lastRoutedTurn !== undefined && !count(value.lastRoutedTurn)) ||
      (value.transition !== undefined && !transition(value.transition)) ||
      (value.lastRejected !== undefined && (!objectWithKeys(value.lastRejected, ["turn", "configRevision", "configFingerprint", "from", "to"]) || !count(value.lastRejected.turn) || !((count(value.lastRejected.configRevision) && value.lastRejected.configFingerprint === undefined) || (value.lastRejected.configRevision === undefined && typeof value.lastRejected.configFingerprint === "string" && /^[a-f0-9]{64}$/.test(value.lastRejected.configFingerprint))) || !tier(value.lastRejected.from) || !tier(value.lastRejected.to))) ||
      (value.rejections !== undefined && (!objectWithKeys(value.rejections, ["turn", "configFingerprint", "entries"]) || !count(value.rejections.turn) || typeof value.rejections.configFingerprint !== "string" || !/^[a-f0-9]{64}$/.test(value.rejections.configFingerprint) || !Array.isArray(value.rejections.entries) || value.rejections.entries.length === 0 || !value.rejections.entries.every((entry: unknown) => objectWithKeys(entry, ["from", "to"]) && tier(entry.from) && tier(entry.to))))) {
    throw new TypeError("Invalid stored session");
  }
  const copyTier = ({ name, providerID, model, variant }: AppliedTier): AppliedTier => ({ name, providerID, model, variant });
  const saved = value as unknown as StoredSession;
  const lastRejected = saved.lastRejected && { ...saved.lastRejected, from: copyTier(saved.lastRejected.from), to: copyTier(saved.lastRejected.to) };
  const rejections = saved.rejections && { ...saved.rejections, entries: saved.rejections.entries.map(({ from, to }) => ({ from: copyTier(from), to: copyTier(to) })) };
  if (saved.version === 2) return {
    version: 2, applied: null, configRevision: saved.configRevision, turn: saved.turn,
    ...(saved.forcedTier === undefined ? {} : { forcedTier: saved.forcedTier }),
    ...(lastRejected === undefined ? {} : { lastRejected }),
    ...(rejections === undefined ? {} : { rejections }),
  };
  return {
    version: 1,
    applied: copyTier(saved.applied),
    configRevision: saved.configRevision,
    turn: saved.turn,
    ...(saved.forcedTier === undefined ? {} : { forcedTier: saved.forcedTier }),
    ...(saved.lastRoutedTurn === undefined ? {} : { lastRoutedTurn: saved.lastRoutedTurn }),
    ...(lastRejected === undefined ? {} : { lastRejected }),
    ...(rejections === undefined ? {} : { rejections }),
    ...(saved.transition === undefined ? {} : {
      transition: {
        id: saved.transition.id,
        from: copyTier(saved.transition.from),
        to: copyTier(saved.transition.to),
        phase: saved.transition.phase,
        ...(saved.transition.formID === undefined ? {} : { formID: saved.transition.formID }),
      },
    }),
  };
}

export function createSessionStateStore(storage: SessionStorage): SessionStateStore {
  const key = (sessionID: string) => `tier-router:session:${sessionID}`;
  return {
    async load(sessionID, signal) {
      const value = await storage.get(key(sessionID), signal);
      return value === undefined ? undefined : validated(value);
    },
    async save(sessionID, state, signal) {
      await storage.set(key(sessionID), validated(state), signal);
    },
  };
}
