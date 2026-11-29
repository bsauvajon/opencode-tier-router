import { appendFileSync, mkdirSync } from "node:fs";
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
