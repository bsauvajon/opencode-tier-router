import { expect, test } from "bun:test";
import { createRouter } from "../src/router";
import { fakeDeps } from "./helpers";
import { createSessionStateStore } from "../src/session-state";
import type { ConfirmResult, Proposal } from "../src/confirmation";
import type { RoutingEvent, StoredSession } from "../src/types";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const resolve = (sessionID: string, kind: string, id = "auto") => ({
  sessionID,
  kind,
  model: { providerID: "opencode-go", id } as { providerID: string; id: string; variant?: string },
});

test("remplace auto par le palier décidé", async () => {
  const r = createRouter(fakeDeps({ jev: { index: 3, kind: "implement", confidence: 0.9, costUsd: 0, reportedCostUsd: 0, tokens: null, costCapped: false } }));
  const event = resolve("ses_1", "primary");
  await r.onModelResolve(event as any);
  expect(event.model).toEqual({ providerID: "opencode-go", id: "qwen4-max", variant: "high" });
});

test("chaque décision journalisée porte le contexte d'audit", async () => {
  const captured: Record<string, unknown>[] = [];
  const r = createRouter(
    fakeDeps({
      jev: { index: 3, kind: "implement", confidence: 0.9, costUsd: 0, reportedCostUsd: 0, tokens: null, costCapped: false },
      log: (entry) => captured.push(entry),
    }),
  );
  await r.onModelResolve(resolve("ses_audit", "primary") as any);
  const entry = captured.find((e) => e.tier === "pro" || e.phase === "selected");
  expect(entry).toBeDefined();
  expect(entry?.turn).toBe(0);
  expect(entry?.taskKind).toBe("implement");
  expect(entry?.classifier).toBe("jev");
  expect(entry?.confidence).toBe(0.9);
  expect(entry?.proposedTier).toBe("pro");
  expect(entry?.proposedIndex).toBe(3);
  expect(typeof entry?.contextTokens).toBe("number");
  expect(typeof entry?.cachedTokens).toBe("number");
  expect(entry).toHaveProperty("classifierCostUsd");
  expect(entry).toHaveProperty("classifierTokens");
});

test("un prompt minuscule journalise des champs nuls", async () => {
  const captured: Record<string, unknown>[] = [];
  const r = createRouter(fakeDeps({ jev: null, prompt: "ok", log: (entry) => captured.push(entry) }));
  await r.onModelResolve(resolve("ses_tiny", "primary") as any);
  const entry = captured.find((e) => e.source === "tiny" || e.phase === "selected");
  expect(entry).toBeDefined();
  expect(entry?.taskKind).toBeNull();
  expect(entry?.classifier).toBeNull();
  expect(entry?.confidence).toBeNull();
  expect(entry?.proposedTier).toBeNull();
  expect(entry?.proposedIndex).toBeNull();
});

test("en shadow, sert le palier de repli et n'applique pas la décision", async () => {
  const r = createRouter(
    fakeDeps({ jev: { index: 4, kind: "debug", confidence: 0.9, costUsd: 0, reportedCostUsd: 0, tokens: null, costCapped: false }, mode: "shadow" }),
  );
  const event = resolve("ses_2", "primary");
  await r.onModelResolve(event as any);
  expect(event.model.id).toBe("glm-5.3-flash");
  expect(r.status("ses_2")?.wouldTier?.name).toBe("strong");
});

test("ne touche jamais un modèle qui n'est pas auto", async () => {
  const r = createRouter(fakeDeps({ jev: { index: 4, kind: "plan", confidence: 0.9, costUsd: 0, reportedCostUsd: 0, tokens: null, costCapped: false } }));
  const event = resolve("ses_3", "primary", "kimi-k3.1-pro");
  await r.onModelResolve(event as any);
  expect(event.model).toEqual({ providerID: "opencode-go", id: "kimi-k3.1-pro" });
});

test("une panne Jev laisse la requête partir sur l'état courant", async () => {
  const r = createRouter(fakeDeps({ jev: null, throws: true }));
  const event = resolve("ses_4", "primary");
  await expect(r.onModelResolve(event as any)).resolves.toBeUndefined();
  expect(event.model.id).toBe("glm-5.3-flash");
});

test("compaction et generate vont au palier le moins cher", async () => {
  const r = createRouter(fakeDeps({ jev: { index: 5, kind: "plan", confidence: 0.9, costUsd: 0, reportedCostUsd: 0, tokens: null, costCapped: false } }));
  for (const kind of ["compaction", "generate"]) {
    const event = resolve(`ses_5_${kind}`, kind);
    await r.onModelResolve(event as any);
    expect(event.model.id).toBe("glm-5.3-flash");
  }
});

test("prompt très court : pas d'appel Jev", async () => {
  const deps = fakeDeps({ jev: { index: 5, kind: "chat", confidence: 0.9, costUsd: 0, reportedCostUsd: 0, tokens: null, costCapped: false }, prompt: "" });
  const r = createRouter(deps);
  await r.onModelResolve(resolve("ses_6", "primary") as any);
  expect(deps.calls).toBe(0);
});

test("écrit une décision exploitable dans le journal", async () => {
  const lines: string[] = [];
  const r = createRouter(
    fakeDeps({
      jev: { index: 2, kind: "refactor", confidence: 0.7, costUsd: 0.0001, reportedCostUsd: 0.0001, tokens: null, costCapped: false },
      log: (e) => lines.push(JSON.stringify(e)),
    }),
  );
  await r.onModelResolve(resolve("ses_7", "primary") as any);
  const entry = JSON.parse(lines.at(-1)!);
  expect(entry).toMatchObject({
    sessionID: "ses_7",
    kind: "primary",
    source: "jev",
    tier: "standard",
    model: "mimo-v2.6-pro",
    variant: null,
  });
  expect(JSON.stringify(entry)).not.toContain("promptText");
});

test("un forçage de palier est respecté puis libéré", async () => {
  const r = createRouter(fakeDeps({ jev: { index: 0, kind: "chat", confidence: 0.9, costUsd: 0, reportedCostUsd: 0, tokens: null, costCapped: false } }));
  r.setForced("ses_8", "max");
  const forced = resolve("ses_8", "primary");
  await r.onModelResolve(forced as any);
  expect(forced.model.id).toBe("gemini-4-argon");
  r.setForced("ses_8", null);
  r.onPrompt({ sessionID: "ses_8" });
  const released = resolve("ses_8", "primary");
  await r.onModelResolve(released as any);
  expect(released.model.id).toBe("glm-5.3-flash");
  expect(r.status("ses_8")?.tier.name).toBe("quick");
});

test("la continuation lit le dernier message utilisateur, pas la réponse de l'assistant", async () => {
  const deps = fakeDeps({ jev: { index: 1, kind: "implement", confidence: 0.8, costUsd: 0, reportedCostUsd: 0, tokens: null, costCapped: false } });
  deps.readTurns = async () => [
    { role: "user" as const, text: "implémente le endpoint de paiement avec idempotence" },
    { role: "assistant" as const, text: "ok" },
  ];
  const r = createRouter(deps);
  await r.onModelResolve(resolve("ses_9", "primary") as any);
  expect(deps.calls).toBe(1);
});

test("contexte illisible : garde le palier courant sans appeler Jev", async () => {
  const lines: string[] = [];
  const deps = fakeDeps({
    jev: { index: 5, kind: "plan", confidence: 0.9, costUsd: 0, reportedCostUsd: 0, tokens: null, costCapped: false },
    log: (e) => lines.push(JSON.stringify(e)),
  });
  deps.readTurns = async () => [];
  const r = createRouter(deps);
  const event = resolve("ses_10", "primary");
  await r.onModelResolve(event as any);
  expect(deps.calls).toBe(0);
  expect(event.model.id).toBe("glm-5.3-flash");
  expect(JSON.parse(lines.at(-1)!).source).toBe("sticky");
});

test("une descente n'est autorisée qu'au tour utilisateur suivant", async () => {
  const deps = fakeDeps({ jev: { index: 4, kind: "debug", confidence: 0.9, costUsd: 0, reportedCostUsd: 0, tokens: null, costCapped: false } });
  const r = createRouter(deps);
  await r.onModelResolve(resolve("ses_11", "primary") as any);
  expect(r.status("ses_11")?.tier.name).toBe("strong");

  deps.askJev = async () => ({ index: 0, kind: "chat", confidence: 0.9, costUsd: 0, reportedCostUsd: 0, tokens: null, costCapped: false });
  const sameTurn = resolve("ses_11", "primary");
  await r.onModelResolve(sameTurn as any);
  expect(sameTurn.model.id).not.toBe("glm-5.3-flash");

  r.onPrompt({ sessionID: "ses_11" });
  const nextTurn = resolve("ses_11", "primary");
  await r.onModelResolve(nextTurn as any);
  expect(nextTurn.model.id).toBe("glm-5.3-flash");
});

test("la garde de capacité lit le contexte réel du dernier pas", async () => {
  const deps = fakeDeps({ jev: { index: 5, kind: "implement", confidence: 0.9, costUsd: 0, reportedCostUsd: 0, tokens: null, costCapped: false } });
  deps.usage = () => ({ contextTokens: 90_000, cachedTokens: 0, outputTokens: 200_000 });
  const r = createRouter(deps);
  const event = resolve("ses_12", "primary");
  await r.onModelResolve(event as any);
  expect(event.model.id).toBe("deepseek-v4.1-flash");
});

test("une décision heuristique est journalisée comme telle", async () => {
  const lines: string[] = [];
  const deps = fakeDeps({
    jev: null,
    log: (e) => lines.push(JSON.stringify(e)),
    prompt: "conçois l'architecture du cache distribué et le plan de migration",
  });
  const r = createRouter(deps);
  await r.onModelResolve(resolve("ses_13", "primary") as any);
  const entry = JSON.parse(lines.at(-1)!);
  expect(entry.classifier).toBe("heuristic");
  expect(entry.source).toBe("heuristic");
});

function gated() {
  const deps = fakeDeps({ jev: { index: 3, kind: "implement", confidence: 0.9, costUsd: 0, reportedCostUsd: 0, tokens: null, costCapped: false } });
  const config = deps.config();
  config.feedback = "confirmation";
  let revision = 0;
  let allowed = true;
  const records = new Map<string, unknown>();
  const proposals: Proposal[] = [];
  const events: RoutingEvent[] = [];
  const cancellations: string[] = [];
  const stateStore = createSessionStateStore({
    get: async (key) => records.get(key),
    set: async (key, value) => { records.set(key, structuredClone(value)); },
  });
  const extra = {
    ...deps,
    snapshot: () => ({ config, tiers: deps.tiers(), revision, routingAllowed: allowed }),
    stateStore,
    confirm: async (proposal: Proposal, context: { signal: AbortSignal; recordFormID(formID: string): Promise<void> }): Promise<ConfirmResult> => {
      proposals.push(proposal);
      await context.recordFormID("frm_test");
      return { kind: "accepted", via: "reply" };
    },
    cancelForm: async (sessionID: string, formID: string) => { cancellations.push(`${sessionID}:${formID}`); },
    emit: (event: RoutingEvent) => events.push(event),
  };
  return { deps: extra, config, records, proposals, events, cancellations, revise: () => revision++, disallow: () => { allowed = false; } };
}

const context = () => ({ signal: new AbortController().signal });

test("confirmation du premier choix persiste puis applique exactement la proposition", async () => {
  const h = gated();
  const r = createRouter(h.deps);
  const event = resolve("ses_gate", "primary");
  await r.onModelResolve(event, context());
  expect(h.proposals).toHaveLength(1);
  expect(h.proposals[0].from.name).toBe("quick");
  expect(h.proposals[0].to.name).toBe("pro");
  expect(event.model.id).toBe(h.proposals[0].to.model);
  expect((await h.deps.stateStore.load("ses_gate"))?.applied).toEqual(h.proposals[0].to);
  expect(h.events.at(-1)?.status).toBe("selected");
});

test("un refus conserve le modèle courant et ne repropose pas au même tour", async () => {
  const h = gated();
  let count = 0;
  h.deps.confirm = async () => { count++; return { kind: "rejected" }; };
  const r = createRouter(h.deps);
  for (let i = 0; i < 2; i++) {
    const event = resolve("ses_reject", "primary");
    await r.onModelResolve(event, context());
    expect(event.model.id).toBe("glm-5.3-flash");
  }
  expect(count).toBe(1);
});

test("routingAllowed false laisse le modèle intact", async () => {
  const h = gated(); h.disallow();
  const event = resolve("ses_disabled", "primary");
  await createRouter(h.deps).onModelResolve(event, context());
  expect(event.model.id).toBe("auto");
  expect(h.proposals).toHaveLength(0);
});

test("un forçage persiste et confirme même sur prompt court après redémarrage", async () => {
  const h = gated();
  h.deps.readTurns = async () => [{ role: "user", text: "ok" }];
  await createRouter(h.deps).setForced("ses_force", "max");
  const r = createRouter(h.deps);
  const event = resolve("ses_force", "primary");
  await r.onModelResolve(event, context());
  expect(h.proposals[0].to.name).toBe("max");
  expect(event.model.id).toBe("gemini-4-argon");
});

test("reprise pending annule le formulaire, reprise applying bloque", async () => {
  const h = gated();
  const tier = (index: number) => ({ ...h.deps.tiers()[index].tier, providerID: "opencode-go" });
  const stored: StoredSession = { version: 1, applied: tier(0), configRevision: 0, turn: 0,
    transition: { id: "old", from: tier(0), to: tier(3), phase: "pending", formID: "frm_old" } };
  await h.deps.stateStore.save("ses_pending", stored);
  await h.deps.stateStore.save("ses_applying", { ...stored, transition: { ...stored.transition!, phase: "applying" } });
  const r = createRouter(h.deps);
  const pending = resolve("ses_pending", "primary");
  await r.onModelResolve(pending, context());
  expect(h.cancellations).toEqual(["ses_pending:frm_old"]);
  const applying = resolve("ses_applying", "primary");
  await r.onModelResolve(applying, context());
  expect(applying.model.id).toBe("auto");
});

test("changement de configuration pendant confirmation invalide la proposition", async () => {
  const h = gated();
  h.deps.confirm = async () => { h.revise(); return { kind: "accepted", via: "reply" }; };
  const event = resolve("ses_revision", "primary");
  await createRouter(h.deps).onModelResolve(event, context());
  expect(event.model.id).toBe("auto");
});

test("arrêt pendant lecture ne déclenche ni classifieur ni mutation tardive", async () => {
  const h = gated();
  let finish!: (turns: Array<{ role: "user"; text: string }>) => void;
  let started!: () => void;
  let received: AbortSignal | undefined;
  const reading = new Promise<void>((resolve) => { started = resolve; });
  h.deps.readTurns = (_sessionID, signal) => { received = signal; started(); return new Promise((resolve) => { finish = resolve; }); };
  const controller = new AbortController();
  const event = resolve("ses_stop", "primary");
  const operation = (createRouter(h.deps as any).onModelResolve as any)(event, { signal: controller.signal });
  await reading; controller.abort(); finish([{ role: "user", text: "implémente ce changement maintenant" }]);
  await operation;
  expect(event.model.id).toBe("auto");
  expect(h.proposals).toHaveLength(0);
  expect(h.deps.calls).toBe(0);
  expect(received?.aborted).toBe(true);
  expect(h.events).toEqual([]);
});

test("arrêt pendant classification ignore résultat ou erreur tardive", async () => {
  for (const outcome of ["result", "error"] as const) {
    const h = gated();
    let finish!: () => void;
    let started!: () => void;
    let received: AbortSignal | undefined;
    let recorded = 0;
    const ready = new Promise<void>((resolve) => { started = resolve; });
    h.deps.ledger = { ...h.deps.ledger, record: () => { recorded++; } };
    h.deps.askJev = (_input, signal) => {
      received = signal;
      started();
      return new Promise((resolve, reject) => {
        finish = () => outcome === "result"
          ? resolve({ index: 3, kind: "implement", confidence: 1, costUsd: 0.001, reportedCostUsd: 0.001, tokens: null, costCapped: false })
          : reject(new Error("model not found"));
      });
    };
    const controller = new AbortController();
    const event = resolve(`ses_stop_${outcome}`, "primary");
    const operation = createRouter(h.deps).onModelResolve(event, { signal: controller.signal });
    await ready;
    controller.abort();
    finish();
    await operation;
    expect(received?.aborted).toBe(true);
    expect(event.model.id).toBe("auto");
    expect(h.proposals).toEqual([]);
    expect(h.events).toEqual([]);
    expect(recorded).toBe(0);
  }
});

test("plugin libère le routeur quand un prompt interrompt un classifieur bloqué", async () => {
  const home = mkdtempSync(join(tmpdir(), "abort-test-"));
  const script = `
    import plugin from './index.ts';
    import { DEFAULT_SOURCE_MODEL_ID } from './src/config';
    import { Effect, Exit, Scope, Stream } from 'effect';
    const hooks = new Map(), values = new Map();
    const source = { providerID: 'opencode-go', modelID: DEFAULT_SOURCE_MODEL_ID, variants: [], cost: [{ input: 1, output: 1 }], limit: { context: 100000, output: 10000 } };
    let started, release;
    const ready = new Promise((resolve) => { started = resolve; });
    const decision = new Promise((resolve) => { release = resolve; });
    const ctx = {
      app: { version: 'test' }, location: { directory: process.cwd() }, options: {},
      model: { list: () => Effect.succeed({ data: [source] }), transform: (fn) => Effect.sync(() => fn({ get: () => source, update: () => {} })) },
      storage: { get: (k) => Effect.sync(() => values.get(k)), set: (k, v) => Effect.sync(() => { values.set(k, v); }) },
      rpc: { register: () => Effect.succeed({ events: { emit: () => Effect.void }, dispose: Effect.void }) },
      command: { transform: (fn) => Effect.sync(() => fn({ add() {} })) }, tool: { transform: (fn) => Effect.sync(() => fn({ add() {} })) },
      session: { hook: (name, fn) => Effect.sync(() => { hooks.set(name, fn); }), context: () => Effect.succeed([{ type: 'user', text: 'implémente ce changement maintenant' }]), synthetic: () => Effect.void },
      event: { subscribe: () => Stream.never }, experimental: { generate: { decisions: () => Effect.tryPromise({ try: () => { started(); return decision; }, catch: (e) => e }) } },
    };
    const scope = await Effect.runPromise(Scope.make());
    await Effect.runPromise(Effect.provideService(plugin.effect(ctx), Scope.Scope, scope));
    const request = { sessionID: 'abort', kind: 'primary', model: { providerID: 'opencode-go', id: 'auto' } };
    const resolving = Effect.runPromise(hooks.get('experimental.model.resolve')(request));
    await ready;
    const prompt = Effect.runPromise(hooks.get('prompt')({ sessionID: 'abort' }));
    let timer;
    const released = await Promise.race([prompt.then(() => true), new Promise((resolve) => { timer = setTimeout(() => resolve(false), 200); })]);
    clearTimeout(timer);
    release({ answers: [] });
    await Promise.all([resolving, prompt]);
    console.log(JSON.stringify({ released, model: request.model.id }));
    await Effect.runPromise(Scope.close(scope, Exit.void));
  `;
  try {
    const child = Bun.spawn([process.execPath, "-e", script], { cwd: process.cwd(), env: { ...process.env, HOME: home }, stdout: "pipe", stderr: "pipe" });
    const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    expect({ code, stderr }).toEqual({ code: 0, stderr: "" });
    expect(JSON.parse(stdout)).toEqual({ released: true, model: "auto" });
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("résolutions simultanées : seule la proposition la plus récente est appliquée", async () => {
  const h = gated();
  let release!: () => void;
  let started!: () => void;
  const ready = new Promise<void>((resolve) => { started = resolve; });
  let count = 0;
  h.deps.confirm = async () => {
    count++;
    if (count === 1) { started(); await new Promise<void>((resolve) => { release = resolve; }); }
    return { kind: "accepted", via: "timeout" };
  };
  const r = createRouter(h.deps);
  const first = resolve("ses_parallel", "primary"), second = resolve("ses_parallel", "primary");
  const a = r.onModelResolve(first, context());
  await ready;
  const b = r.onModelResolve(second, context());
  await b;
  release(); await a;
  expect(count).toBe(2);
  expect(first.model.id).toBe("auto");
  expect(second.model.id).toBe("qwen4-max");
});

test("une autre session ne reste pas bloquée par confirmation en attente", async () => {
  const h = gated();
  let release!: () => void;
  let started!: () => void;
  const ready = new Promise<void>((resolve) => { started = resolve; });
  h.deps.confirm = async (proposal) => {
    if (proposal.sessionID === "ses_wait") { started(); await new Promise<void>((resolve) => { release = resolve; }); }
    return { kind: "accepted", via: "reply" };
  };
  const r = createRouter(h.deps);
  const first = r.onModelResolve(resolve("ses_wait", "primary"), context());
  await ready;
  const other = resolve("ses_other", "primary");
  await r.onModelResolve(other, context());
  expect(other.model.id).toBe("qwen4-max");
  release(); await first;
});

test("forçage et nouveau tour en attente invalident proposition sans perdre leur état", async () => {
  const h = gated();
  let release!: () => void;
  let started!: () => void;
  const ready = new Promise<void>((resolve) => { started = resolve; });
  h.deps.confirm = async () => { started(); await new Promise<void>((resolve) => { release = resolve; }); return { kind: "accepted", via: "reply" }; };
  const r = createRouter(h.deps);
  const event = resolve("ses_queue", "primary");
  const first = r.onModelResolve(event, context());
  await ready;
  const forced = r.setForced("ses_queue", "max");
  const prompt = r.onPrompt({ sessionID: "ses_queue" }, context());
  await Promise.all([forced, prompt]);
  release(); await first;
  const state = await h.deps.stateStore.load("ses_queue");
  expect(event.model.id).toBe("auto");
  expect(state?.forcedTier).toBe("max");
  expect(state?.turn).toBe(1);
});

test("arrêt après acceptation ne permet pas l'application", async () => {
  const h = gated();
  const controller = new AbortController();
  h.deps.confirm = async () => { controller.abort(); return { kind: "accepted", via: "reply" }; };
  const event = resolve("ses_cancel_accept", "primary");
  await createRouter(h.deps).onModelResolve(event, { signal: controller.signal });
  expect(event.model.id).toBe("auto");
});

test("en confirmation les tâches auxiliaires conservent le modèle courant", async () => {
  const h = gated();
  const r = createRouter(h.deps);
  await r.onModelResolve(resolve("ses_aux", "primary"), context());
  for (const kind of ["compaction", "title", "generate"]) {
    const event = resolve("ses_aux", kind);
    await r.onModelResolve(event, context());
    expect(event.model.id).toBe("qwen4-max");
  }
  expect(h.proposals).toHaveLength(1);
});

test("réordonnancement conserve identité, suppression bloque sans substituer", async () => {
  const h = gated();
  const r = createRouter(h.deps);
  await r.onModelResolve(resolve("ses_reorder", "primary"), context());
  h.config.tiers.reverse(); h.revise();
  h.deps.readTurns = async () => [{ role: "user", text: "ok" }];
  const reordered = resolve("ses_reorder", "primary");
  await r.onModelResolve(reordered, context());
  expect(reordered.model.id).toBe("qwen4-max");
  h.config.tiers = h.config.tiers.filter((t) => t.name !== "pro"); h.revise();
  const removed = resolve("ses_reorder", "primary");
  await r.onModelResolve(removed, context());
  expect(removed.model.id).toBe("auto");
});
