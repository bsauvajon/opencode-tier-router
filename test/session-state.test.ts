import { expect, test } from "bun:test";
import { createSessionStateStore, type SessionStorage } from "../src/session-state";
import type { StoredSession } from "../src/types";

const applied = { name: "standard", providerID: "provider", model: "model-a", variant: null };
const next = { name: "pro", providerID: "provider", model: "model-b", variant: "high" };
const state: StoredSession = {
  version: 1, applied, configRevision: 7, turn: 3, forcedTier: "standard", lastRoutedTurn: 2,
  transition: { id: "transition-1", from: applied, to: next, phase: "pending", formID: "form-1" },
};

function memory(): SessionStorage {
  const values = new Map<string, unknown>();
  return {
    async get(key) { return values.get(key); },
    async set(key, value) { values.set(key, JSON.parse(JSON.stringify(value))); },
  };
}

test("deux instances retrouvent identité et transition sans contenu de conversation", async () => {
  const storage = memory();
  const first = createSessionStateStore(storage);
  const second = createSessionStateStore(storage);
  await first.save("session", state);
  const restored = await second.load("session");
  expect(restored).toEqual(state);
  expect(await second.load("other")).toBeUndefined();
  expect(JSON.stringify(restored)).not.toMatch(/prompt|secret/i);
  // Identity is independent of index, but changing a model changes identity.
  const reordered = [next, applied];
  expect(reordered.findIndex((tier) => JSON.stringify(tier) === JSON.stringify(restored!.applied))).toBe(1);
  expect({ ...applied, model: "model-replaced" }).not.toEqual(restored!.applied);
});

test("une transition applying reste présente et ne choisit pas de modèle automatiquement", async () => {
  const store = createSessionStateStore(memory());
  const ambiguous: StoredSession = { ...state, transition: { ...state.transition!, phase: "applying" } };
  await store.save("session", ambiguous);
  expect(await store.load("session")).toEqual(ambiguous);
});

test("dernier refus durable conserve empreinte et identités sans données privées", async () => {
  const store = createSessionStateStore(memory());
  const refused: StoredSession = { ...state, lastRejected: { turn: 3, configFingerprint: "a".repeat(64), from: applied, to: next } };
  await store.save("session", refused);
  expect(await store.load("session")).toEqual(refused);
  expect(JSON.stringify(await store.load("session"))).not.toMatch(/prompt|secret/i);
  const legacy: StoredSession = { ...state, lastRejected: { turn: 3, configRevision: 7, from: applied, to: next } };
  await store.save("legacy", legacy);
  expect(await store.load("legacy")).toEqual(legacy);
});

test("la sérialisation ne peut injecter du contenu privé dans le checkpoint", async () => {
  const storage = memory();
  const store = createSessionStateStore(storage);
  const injected = { ...state };
  Object.defineProperty(injected, "toJSON", { value: () => ({ ...state, prompt: "secret" }) });
  await store.save("s", injected);
  expect(await store.load("s")).toEqual(state);
});

test("les erreurs de stockage et les signaux sont propagés", async () => {
  const failure = new Error("storage failure");
  const controller = new AbortController();
  controller.abort();
  const store = createSessionStateStore({
    async get(_key, signal) { signal?.throwIfAborted(); throw failure; },
    async set(_key, _value, signal) { signal?.throwIfAborted(); throw failure; },
  });
  await expect(store.load("s")).rejects.toBe(failure);
  await expect(store.save("s", state)).rejects.toBe(failure);
  await expect(store.load("s", controller.signal)).rejects.toBe(controller.signal.reason);
  await expect(store.save("s", state, controller.signal)).rejects.toBe(controller.signal.reason);
});

test.each([
  null, {}, { ...state, version: 2 }, { ...state, turn: -1 },
  { ...state, applied: { ...applied, variant: 1 } },
  { ...state, transition: { ...state.transition, phase: "done" } },
  { ...state, lastRejected: { turn: 3, configRevision: 7, from: applied, to: next, prompt: "private" } },
  { ...state, lastRejected: { turn: 3, configFingerprint: "bad", from: applied, to: next } },
  { ...state, lastRejected: { turn: 3, configRevision: 7, configFingerprint: "a".repeat(64), from: applied, to: next } },
  { ...state, rejections: { turn: 3, configFingerprint: "a".repeat(64), entries: [{ from: applied, to: next, prompt: "private" }] } },
  { ...state, rejections: { turn: 3, configFingerprint: "bad", entries: [{ from: applied, to: next }] } },
  { ...state, rejections: { turn: 3, configFingerprint: "a".repeat(64), entries: [] } },
  { ...state, prompt: "private" },
])("record invalide rejeté en lecture et écriture: %j", async (invalid) => {
  let written = false;
  const store = createSessionStateStore({ async get() { return invalid; }, async set() { written = true; } });
  await expect(store.load("s")).rejects.toThrow();
  await expect(store.save("s", invalid as StoredSession)).rejects.toThrow();
  expect(written).toBe(false);
});
