import { appendFileSync, closeSync, mkdirSync, openSync, readFileSync, statSync, unlinkSync } from "node:fs";
import { dirname } from "node:path";
import type { Spend } from "./types";

export interface SpendEntry {
  id: string;
  at: number;
  costUsd: number;
}

export interface DailySpend {
  day: string;
  usd: number;
}

export interface SpendLedger {
  record(entry: SpendEntry): void;
  snapshot(now?: number): Spend;
  /** Totals for the last `days` local days, oldest first. */
  daily(days: number, now?: number): DailySpend[];
}

const pad = (value: number) => String(value).padStart(2, "0");

/** Local calendar day, `YYYY-MM-DD`. */
export function dayKey(ts: number): string {
  const d = new Date(ts);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

/** Local calendar month, `YYYY-MM`. */
export function monthKey(ts: number): string {
  const d = new Date(ts);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}`;
}

/**
 * Append-only, machine-wide spend journal. Every project that loads the
 * plugin sees the same `session.step.ended` events, so entries are keyed by
 * assistant message ID and counted once.
 */
export async function openLedger(path: string): Promise<SpendLedger> {
  mkdirSync(dirname(path), { recursive: true });
  const seen = new Set<string>();
  const entries: SpendEntry[] = [];
  let text = "";
  let seenSize = 0;
  try {
    text = readFileSync(path, "utf8");
    seenSize = statSync(path).size;
  } catch {
    text = "";
  }
  const ingest = (chunk: string) => {
  for (const line of chunk.split("\n")) {
    if (!line.trim()) continue;
    try {
      const parsed = JSON.parse(line) as Partial<SpendEntry>;
      if (typeof parsed.id !== "string" || typeof parsed.at !== "number" || typeof parsed.costUsd !== "number") {
        continue;
      }
      if (seen.has(parsed.id)) continue;
      seen.add(parsed.id);
      entries.push({ id: parsed.id, at: parsed.at, costUsd: parsed.costUsd });
    } catch {
      continue;
    }
  }
  };
  ingest(text);

  const refresh = () => {
    try {
      const size = statSync(path).size;
      if (size < seenSize) {
        // The file shrank (rotation or truncation): re-ingest from the start.
        // `seen` keeps already-known ids from being counted twice.
        seenSize = 0;
      }
      if (size <= seenSize) return;
      const current = readFileSync(path, "utf8");
      const fresh = current.slice(seenSize);
      seenSize = size;
      ingest(fresh);
    } catch {
      /* ignore */
    }
  };

  return {
    record(entry) {
      if (!entry.id || !Number.isFinite(entry.costUsd) || entry.costUsd <= 0) return;
      refresh();
      if (seen.has(entry.id)) return;
      const lockPath = `${path}.lock`;
      let locked = false;
      for (let attempt = 0; attempt < 5 && !locked; attempt += 1) {
        try {
          const fd = openSync(lockPath, "wx");
          closeSync(fd);
          locked = true;
        } catch {
          try {
            const st = statSync(lockPath);
            if (Date.now() - st.mtimeMs > 2000) {
              unlinkSync(lockPath);
              continue;
            }
          } catch {
            /* ignore */
          }
          try {
            const buf = new Int32Array(new SharedArrayBuffer(4));
            Atomics.wait(buf, 0, 0, 5);
          } catch {
            /* ignore */
          }
        }
      }
      try {
        refresh();
        if (seen.has(entry.id)) return;
        seen.add(entry.id);
        entries.push(entry);
        try {
          appendFileSync(path, `${JSON.stringify(entry)}\n`, "utf8");
          seenSize = statSync(path).size;
        } catch {
          /* an unwritable ledger must never break a request */
        }
      } finally {
        if (locked) {
          try {
            unlinkSync(lockPath);
          } catch {
            /* ignore */
          }
        }
      }
    },
    daily(days, now = Date.now()) {
      refresh();
      const buckets = new Map<string, number>();
      for (let offset = days - 1; offset >= 0; offset -= 1) {
        buckets.set(dayKey(now - offset * 86_400_000), 0);
      }
      for (const entry of entries) {
        const key = dayKey(entry.at);
        if (buckets.has(key)) buckets.set(key, (buckets.get(key) ?? 0) + entry.costUsd);
      }
      return [...buckets.entries()].map(([day, usd]) => ({ day, usd }));
    },
    snapshot(now = Date.now()) {
      refresh();
      const day = dayKey(now);
      const month = monthKey(now);
      let todayUsd = 0;
      let monthUsd = 0;
      for (const entry of entries) {
        if (dayKey(entry.at) === day) todayUsd += entry.costUsd;
        if (monthKey(entry.at) === month) monthUsd += entry.costUsd;
      }
      return { todayUsd, monthUsd };
    },
  };
}
