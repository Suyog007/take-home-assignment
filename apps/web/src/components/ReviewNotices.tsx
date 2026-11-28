// Page-level notices about concurrent review outcomes (a 409). They live above
// the cards, not inside one: after a conflict the page reloads and the value
// usually moves to another (often collapsed) section, which recreates its card —
// a message stored in the card would vanish with it.
import { createContext, useCallback, useContext, useMemo, useState, type ReactNode } from "react";

export interface ReviewNotice {
  valueId: string;
  text: string;
}

interface Notices {
  notices: ReviewNotice[];
  /** Replace the notice for this value (one per value). */
  show: (notice: ReviewNotice) => void;
  dismiss: (valueId: string) => void;
}

const Ctx = createContext<Notices>({ notices: [], show: () => undefined, dismiss: () => undefined });

export const useReviewNotices = () => useContext(Ctx);

/** `scope` identifies what the notices are about (the document id); when it changes they are cleared. */
export function ReviewNoticesProvider({ scope, children }: { scope?: string | undefined; children: ReactNode }) {
  const [notices, setNotices] = useState<ReviewNotice[]>([]);
  // Going straight from one document to another keeps this provider mounted, so reset during render (no flash of the old notice).
  const [shownScope, setShownScope] = useState(scope);
  if (shownScope !== scope) {
    setShownScope(scope);
    setNotices([]);
  }
  const show = useCallback((n: ReviewNotice) => setNotices((all) => [...all.filter((x) => x.valueId !== n.valueId), n]), []);
  const dismiss = useCallback((valueId: string) => setNotices((all) => all.filter((x) => x.valueId !== valueId)), []);
  const value = useMemo(() => ({ notices, show, dismiss }), [notices, show, dismiss]);
  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}

export function ReviewNoticesBanner() {
  const { notices, dismiss } = useReviewNotices();
  if (notices.length === 0) return null;
  return (
    <div className="review-notices">
      {notices.map((n) => (
        <div key={n.valueId} className="notice notice-warn" role="alert">
          <div>{n.text}</div>
          <button className="btn btn-small btn-ghost" onClick={() => dismiss(n.valueId)} aria-label="Dismiss">
            Dismiss
          </button>
        </div>
      ))}
    </div>
  );
}
