import type { RouterConfig, Signals, TaskKind, Tier } from "./types";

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
}

export interface JevDecision {
  index: number;
  kind: TaskKind;
  confidence: number;
  costUsd: number;
}

export interface JevDeps {
  decisions: (input: {
    model: { providerID: string; id: string };
    input: DecisionPart[];
    questions: DecisionQuestion[];
  }, signal: AbortSignal) => Promise<DecisionResult>;
  config: RouterConfig;
  onError?: (message: string) => void;
}

export interface JevInput {
  signals: Signals;
  turns: string[];
  spendTodayUsd: number;
}

const TASK_KINDS: TaskKind[] = ["plan", "implement", "debug", "refactor", "review", "explain", "chat"];
const FALLBACK_MODEL = "opencode-go/jev-1.13";
const MAX_TURN_CHARS = 2_000;
const MAX_COST_USD = 0.0005;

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
export function interpret(result: DecisionResult, tiers: Tier[]): JevDecision | null {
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
  const cost = typeof result.cost === "number" && Number.isFinite(result.cost) ? result.cost : 0;
  return { index, kind, confidence, costUsd: Math.min(cost, MAX_COST_USD) };
}

export const parseModel = (ref: string): { providerID: string; id: string } => {
  const slash = ref.indexOf("/");
  if (slash <= 0) return { providerID: "opencode", id: ref };
  return { providerID: ref.slice(0, slash), id: ref.slice(slash + 1) };
};

/** Asks Jev, with a hard time budget and one model fallback. Never throws. */
export async function askJev(deps: JevDeps, input: JevInput, signal: AbortSignal = new AbortController().signal): Promise<JevDecision | null> {
  const questions = buildQuestions(deps.config.tiers);
  const parts = buildInput(input);
  const models = [parseModel(deps.config.classifier.model)];
  if (deps.config.classifier.model !== FALLBACK_MODEL) models.push(parseModel(FALLBACK_MODEL));

  for (const model of models) {
    if (signal.aborted) return null;
    const attempt = Promise.resolve().then(() => {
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
    let outcome: Awaited<typeof attempt>;
    try { outcome = await Promise.race([attempt, timeout]); }
    finally {
      if (timer !== undefined) clearTimeout(timer);
      if (abort) signal.removeEventListener("abort", abort);
    }
    if (signal.aborted) return null;
    if (outcome.ok) {
      const decision = interpret(outcome.result, deps.config.tiers);
      if (decision) return decision;
      continue;
    }
    const message = String((outcome.error as Error)?.message ?? "");
    deps.onError?.(message.slice(0, 200));
    if (!/model|not found|unknown|unsupported/i.test(message)) return null;
  }
  return null;
}
