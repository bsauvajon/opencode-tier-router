import type { RouterConfig, Signals, TaskKind, Tier } from "./types";
import type { SpendLedger } from "./spend";

export interface DecisionQuestion {
  type: "choice" | "score" | "predicate";
  name: string;
  instructions: string;
  choices?: Array<{ value: string | boolean; description?: string }>;
  levels?: Array<{ label: string; description?: string }>;
  criteria?: { true?: string; false?: string };
}

export interface DecisionPart {
  type: "text" | "json" | "file";
  text?: string;
  value?: unknown;
  data?: string;
  mime?: string;
  name?: string;
}

export interface DecisionAnswer {
  type: string;
  name?: string;
  choice?: string | boolean;
  score?: number;
  confidence?: number;
  probabilities?: unknown[];
}

export interface DecisionResult {
  answers: DecisionAnswer[];
  cost?: number;
  tokens?: { input?: number; output?: number };
}

export interface JevDecision {
  index: number;
  kind: TaskKind;
  confidence: number;
  /** Amount to record in the ledger (capped reported cost, nominal estimate, or 0). */
  costUsd: number;
  /** Raw cost reported by the provider, or null when absent. */
  reportedCostUsd: number | null;
  /** Token usage reported by the provider, or null when absent. */
  tokens: { input: number; output: number } | null;
  /** True when a reported cost was reduced by the sanity cap. */
  costCapped: boolean;
}

export interface JevDeps {
  decisions: (input: {
    model: { providerID: string; id: string };
    input: DecisionPart[];
    questions: DecisionQuestion[];
  }, signal: AbortSignal) => Promise<DecisionResult>;
  config: RouterConfig;
  onError?: (message: string) => void;
  log?: (entry: Record<string, unknown>) => void;
  ledger?: SpendLedger;
  now?: () => number;
}

export interface JevInput {
  sessionID: string;
  signals: Signals;
  turns: string[];
  spendTodayUsd: number;
}

const TASK_KINDS: TaskKind[] = ["plan", "implement", "debug", "refactor", "review", "explain", "chat"];
const FALLBACK_MODEL = "opencode-go/jev-1.13";
const MAX_TURN_CHARS = 2_000;

/** Exactly the four axes the hermes-jev-routing plugin asks, in the same order. */
export function buildQuestions(tiers: Tier[]): DecisionQuestion[] {
  return [
    {
      type: "choice",
      name: "task_kind",
      instructions: "Classify what the user is asking the coding agent to do right now.",
      choices: [
        { value: "plan", description: "Design work: architecture, migration strategy, breaking a goal into steps." },
        { value: "implement", description: "Write or change code to add behavior." },
        { value: "debug", description: "Find and fix a failure, a crash, a failing test, a race condition." },
        { value: "refactor", description: "Restructure or rename without changing behavior." },
        { value: "review", description: "Review, audit or verify existing work." },
        { value: "explain", description: "Explain how something works." },
        { value: "chat", description: "Small talk, acknowledgement, or a trivial lookup." },
      ],
    },
    {
      type: "score",
      name: "complexity",
      instructions: "How hard is this step, from routine to architectural?",
      levels: [
        { label: "trivial" },
        { label: "moderate" },
        { label: "substantial" },
        { label: "hard" },
        { label: "architectural" },
      ],
    },
    {
      type: "predicate",
      name: "deep_reasoning",
      instructions: "Does this step likely need extended chain-of-thought rather than pattern matching?",
      criteria: {
        true: "The step involves subtle invariants, concurrency, performance tradeoffs or multi-file reasoning.",
        false: "The step is mechanical, local, or answerable from the immediate context.",
      },
    },
    {
      type: "score",
      name: "deserved_tier",
      instructions: "Pick the model tier this step deserves. Higher tiers cost more, so do not overspend.",
      levels: tiers.map((tier) => ({
        label: tier.name,
        description: `${tier.model}${tier.variant ? ` at ${tier.variant} effort` : ""}`,
      })),
    },
  ];
}

/** Bounded, text-only evidence: never tool output, never file contents. */
export function buildInput(input: JevInput): DecisionPart[] {
  const parts: DecisionPart[] = [];
  for (const turn of input.turns.slice(-3)) {
    if (!turn.trim()) continue;
    parts.push({ type: "text", text: turn.slice(0, MAX_TURN_CHARS) });
  }
  const prompt = input.signals.promptText?.trim();
  if (prompt && !input.turns.some((turn) => turn.includes(prompt.slice(0, 40)))) {
    parts.push({ type: "text", text: prompt.slice(0, MAX_TURN_CHARS) });
  }
  parts.push({
    type: "text",
    text: `context≈${input.signals.contextTokens} tokens; spend today=$${input.spendTodayUsd.toFixed(4)}`,
  });
  return parts;
}

/** Maps a decisions response onto the configured ladder. Returns null when unusable. */
export function interpret(result: DecisionResult, tiers: Tier[], maxCostUsd = 0.01): JevDecision | null {
  const answers = Array.isArray(result.answers) ? result.answers : [];
  const tierAnswer = answers.find((a) => a.name === "deserved_tier" && a.type === "score");
  if (!tierAnswer || typeof tierAnswer.score !== "number" || !Number.isFinite(tierAnswer.score)) {
    return null;
  }
  const kindAnswer = answers.find((a) => a.name === "task_kind" && a.type === "choice");
  const kind = TASK_KINDS.find((k) => k === kindAnswer?.choice) ?? "chat";
  const index = Math.min(tiers.length - 1, Math.max(0, Math.round(tierAnswer.score)));
  const confidence =
    typeof tierAnswer.confidence === "number" && Number.isFinite(tierAnswer.confidence)
      ? tierAnswer.confidence
      : 0;
  const reportedCostUsd =
    typeof result.cost === "number" && Number.isFinite(result.cost) ? result.cost : null;
  const tokens =
    result.tokens && typeof result.tokens.input === "number" && typeof result.tokens.output === "number"
      ? { input: result.tokens.input, output: result.tokens.output }
      : null;
  const recorded = costToRecord({ reportedCostUsd, maxCostUsd });
  return {
    index,
    kind,
    confidence,
    costUsd: recorded ? recorded.costUsd : 0,
    reportedCostUsd,
    tokens,
    costCapped: recorded ? recorded.capped : false,
  };
}

/** Pure recording rule for a classifier or gate cost. */
export function costToRecord(input: {
  reportedCostUsd: number | null;
  maxCostUsd: number;
  estimatedUsdPerCall?: number;
}): { costUsd: number; capped: boolean } | null {
  const { reportedCostUsd, maxCostUsd, estimatedUsdPerCall } = input;
  if (reportedCostUsd !== null && reportedCostUsd > 0) {
    const capped = reportedCostUsd > maxCostUsd;
    return { costUsd: Math.min(reportedCostUsd, maxCostUsd), capped };
  }
  if (reportedCostUsd === 0) return null;
  if (estimatedUsdPerCall !== undefined && estimatedUsdPerCall > 0) {
    return { costUsd: Math.min(estimatedUsdPerCall, maxCostUsd), capped: false };
  }
  return null;
}

export const parseModel = (ref: string): { providerID: string; id: string } => {
  const slash = ref.indexOf("/");
  if (slash <= 0) return { providerID: "opencode", id: ref };
  return { providerID: ref.slice(0, slash), id: ref.slice(slash + 1) };
};

/** Asks Jev, with a hard time budget and one model fallback. Never throws. */
export async function askJev(deps: JevDeps, input: JevInput, signal: AbortSignal = new AbortController().signal): Promise<JevDecision | null> {
  const now = deps.now ?? Date.now;
  const questions = buildQuestions(deps.config.tiers);
  const parts = buildInput(input);
  const models = [parseModel(deps.config.classifier.model)];
  if (deps.config.classifier.model !== FALLBACK_MODEL) models.push(parseModel(FALLBACK_MODEL));
  const maxCostUsd = deps.config.classifier.maxCostUsd ?? 0.01;
  const estimatedUsdPerCall = deps.config.classifier.estimatedUsdPerCall;

  for (let attempt = 0; attempt < models.length; attempt += 1) {
    const model = models[attempt];
    if (signal.aborted) return null;
    const startedAt = now();
    const attemptPromise = Promise.resolve().then(() => {
      signal.throwIfAborted();
      return deps.decisions({ model, input: parts, questions }, signal);
    }).then(
      (result) => ({ ok: true as const, result }),
      (error: unknown) => ({ ok: false as const, error }),
    );
    let timer: ReturnType<typeof setTimeout> | undefined;
    let abort: (() => void) | undefined;
    const timeout = new Promise<{ ok: false; error: Error }>((resolve) => {
      abort = () => resolve({ ok: false, error: new Error("aborted") });
      signal.addEventListener("abort", abort, { once: true });
      timer = setTimeout(() => resolve({ ok: false, error: new Error("timeout") }), deps.config.classifier.timeoutMs);
    });
    let outcome: Awaited<typeof attemptPromise>;
    try { outcome = await Promise.race([attemptPromise, timeout]); }
    finally {
      if (timer !== undefined) clearTimeout(timer);
      if (abort) signal.removeEventListener("abort", abort);
    }
    const durationMs = now() - startedAt;
    if (signal.aborted) return null;
    if (outcome.ok) {
      const decision = interpret(outcome.result, deps.config.tiers, maxCostUsd);
      if (decision) {
        const recorded = costToRecord({ reportedCostUsd: decision.reportedCostUsd, maxCostUsd, estimatedUsdPerCall });
        if (recorded && deps.ledger) {
          deps.ledger.record({ id: `classifier:${input.sessionID}:${startedAt}:${attempt}`, at: startedAt, costUsd: recorded.costUsd });
        }
        if (recorded) {
          decision.costUsd = recorded.costUsd;
          decision.costCapped = recorded.capped;
        } else {
          decision.costUsd = 0;
          decision.costCapped = false;
        }
        deps.log?.({
          at: new Date(startedAt).toISOString(),
          source: "classifier-call",
          sessionID: input.sessionID,
          model: `${model.providerID}/${model.id}`,
          attempt,
          durationMs,
          outcome: "ok",
          tokens: decision.tokens,
          costUsd: decision.costUsd,
          reportedCostUsd: decision.reportedCostUsd,
          capped: decision.costCapped,
        });
        return decision;
      }
      deps.log?.({
        at: new Date(startedAt).toISOString(),
        source: "classifier-call",
        sessionID: input.sessionID,
        model: `${model.providerID}/${model.id}`,
        attempt,
        durationMs,
        outcome: "unusable",
      });
      continue;
    }
    const message = String((outcome.error as Error)?.message ?? "");
    const timedOut = /timeout|aborted/i.test(message);
    deps.onError?.(message.slice(0, 200));
    const recorded = costToRecord({ reportedCostUsd: null, maxCostUsd, estimatedUsdPerCall });
    if (recorded && deps.ledger) {
      deps.ledger.record({ id: `classifier:${input.sessionID}:${startedAt}:${attempt}`, at: startedAt, costUsd: recorded.costUsd });
    }
    deps.log?.({
      at: new Date(startedAt).toISOString(),
      source: "classifier-call",
      sessionID: input.sessionID,
      model: `${model.providerID}/${model.id}`,
      attempt,
      durationMs,
      outcome: timedOut ? "timeout" : "error",
      message: message.slice(0, 200),
      costUsd: recorded ? recorded.costUsd : 0,
      capped: recorded ? recorded.capped : false,
    });
    if (!/model|not found|unknown|unsupported/i.test(message)) return null;
  }

  return null;
}

