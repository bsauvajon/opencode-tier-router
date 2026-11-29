import { appendFileSync, mkdirSync, readFileSync } from "node:fs";
import { dirname } from "node:path";

/**
 * Appends one metadata-only JSON object per line. Logging must never break a
 * request, so every filesystem error is swallowed.
 */
export function createJsonlLogger(path: string): (event: Record<string, unknown>) => void {
  return (event) => {
    try {
      mkdirSync(dirname(path), { recursive: true });
      appendFileSync(path, `${JSON.stringify(event)}\n`, "utf8");
    } catch {
      /* ignore */
    }
  };
}

/** Last `limit` decision entries, newest first. Bad lines are skipped. */
export function readDecisions(path: string, limit: number): Record<string, unknown>[] {
  let text = "";
  try {
    text = readFileSync(path, "utf8");
  } catch {
    return [];
  }
  const lines = text.trim().split("\n").filter(Boolean).slice(-limit).reverse();
  const entries: Record<string, unknown>[] = [];
  for (const line of lines) {
    try {
      const parsed = JSON.parse(line) as unknown;
      if (typeof parsed === "object" && parsed !== null) entries.push(parsed as Record<string, unknown>);
    } catch {
      continue;
    }
  }
  return entries;
}
