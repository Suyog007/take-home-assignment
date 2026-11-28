// After a review, the reviewed card moves to another section and the next card
// slides under the cursor. A double-click (or a quick second click) would then
// approve that next value too. So every review button on the page is disabled
// from the click until a moment after the list has settled.
import { createContext, useCallback, useContext, useEffect, useRef, useState, type ReactNode } from "react";

export const SETTLE_MS = 600;

interface Cooldown {
  active: boolean;
  /** Block until released. */
  hold: () => void;
  /** Release SETTLE_MS from now (call once the layout has changed). */
  releaseSoon: () => void;
}

const Ctx = createContext<Cooldown>({ active: false, hold: () => undefined, releaseSoon: () => undefined });

export const useReviewCooldown = () => useContext(Ctx);

export function ReviewCooldownProvider({ children }: { children: ReactNode }) {
  const [active, setActive] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const clear = () => {
    if (timer.current) clearTimeout(timer.current);
    timer.current = null;
  };
  const hold = useCallback(() => {
    clear();
    setActive(true);
  }, []);
  const releaseSoon = useCallback(() => {
    clear();
    timer.current = setTimeout(() => setActive(false), SETTLE_MS);
  }, []);
  useEffect(() => clear, []);
  return <Ctx.Provider value={{ active, hold, releaseSoon }}>{children}</Ctx.Provider>;
}
