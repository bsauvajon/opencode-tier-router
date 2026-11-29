import type { Signals, TaskKind } from "./types";

const RULES: Array<{ kind: TaskKind; pattern: RegExp; weight: number }> = [
  { kind: "plan", pattern: /\b(architecture|architectur|plan|con[çc]ois|design|migration|roadmap)\b/i, weight: 3 },
  { kind: "debug", pattern: /\b(debug|d[ée]bogue|échoue|echoue|error|erreur|trace|race|crash|panic|r[ée]gression)\b/i, weight: 2 },
  { kind: "refactor", pattern: /\b(refactor|refacto|nettoie|renomme|d[ée]place|extrais)\b/i, weight: 1 },
  { kind: "review", pattern: /\b(review|relis|audit|v[ée]rifie)\b/i, weight: 1 },
  { kind: "explain", pattern: /\b(explique|explain|pourquoi|why)\b/i, weight: 0 },
];

export interface HeuristicResult {
  index: number;
  kind: TaskKind;
  confidence: number;
}

/** Cheap, offline fallback when Jev is slow or unavailable. */
export function classifyHeuristically(signals: Signals, tierCount: number): HeuristicResult {
  const text = signals.promptText ?? "";
  let score = 0;
  let kind: TaskKind = "chat";
  let best = 0;
  for (const rule of RULES) {
    const hits = new Set(
      (text.toLowerCase().match(new RegExp(rule.pattern.source, "gi")) ?? []).map((m) => m.toLowerCase()),
    );
    if (hits.size === 0) continue;
    score += rule.weight * hits.size;
    if (rule.weight > best) {
      best = rule.weight;
      kind = rule.weight === 3 ? "plan" : rule.kind;
    }
  }
  if (text.length > 1_200) score += 1;
  if (signals.contextTokens > 40_000) score += 1;
  if (signals.contextTokens > 150_000) score += 2;
  if (signals.recentErrors > 0) score += 1;

  const span = Math.max(1, tierCount - 1);
  const bucket = score <= 1 ? 0 : score <= 3 ? 1 : score <= 5 ? 2 : score <= 7 ? 3 : score <= 9 ? 4 : 5;
  const index = Math.min(tierCount - 1, Math.max(0, Math.round((bucket * span) / 5)));
  return { index, kind, confidence: 0.3 };
}
