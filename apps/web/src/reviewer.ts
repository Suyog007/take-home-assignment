// The reviewer's name: asked once, remembered in this browser (a convenience —
// the name that counts is the one stored on each review in Postgres).
import { useCallback, useSyncExternalStore } from "react";

const KEY = "lomi.reviewer";
const listeners = new Set<() => void>();

function read(): string {
  try {
    return localStorage.getItem(KEY) ?? "";
  } catch {
    return ""; // storage blocked (private mode etc.): ask every session
  }
}

let memory = "";

export function useReviewer(): [string, (name: string) => void] {
  const name = useSyncExternalStore(
    (cb) => {
      listeners.add(cb);
      return () => listeners.delete(cb);
    },
    () => read() || memory,
  );
  const set = useCallback((next: string) => {
    memory = next.trim();
    try {
      localStorage.setItem(KEY, memory);
    } catch {
      // keep it in memory only
    }
    listeners.forEach((l) => l());
  }, []);
  return [name, set];
}
