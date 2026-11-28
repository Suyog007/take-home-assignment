// Asks for the reviewer's name the first time it's needed, then remembers it.
import { createContext, useCallback, useContext, useRef, useState, type ReactNode } from "react";
import { useReviewer } from "../reviewer.js";

interface ReviewerApi {
  name: string;
  /** Resolves with the name (asking first if needed), or null if the user cancels. */
  ensure: () => Promise<string | null>;
  change: () => void;
}

const Ctx = createContext<ReviewerApi | null>(null);

export function useReviewerApi(): ReviewerApi {
  const api = useContext(Ctx);
  if (!api) throw new Error("useReviewerApi outside ReviewerProvider");
  return api;
}

export function ReviewerProvider({ children }: { children: ReactNode }) {
  const [name, setName] = useReviewer();
  const [asking, setAsking] = useState(false);
  const [draft, setDraft] = useState("");
  const pending = useRef<((name: string | null) => void) | null>(null);

  const ask = useCallback(() => {
    setDraft(name);
    setAsking(true);
    return new Promise<string | null>((resolve) => {
      pending.current = resolve;
    });
  }, [name]);

  const ensure = useCallback(() => (name ? Promise.resolve(name) : ask()), [name, ask]);
  const close = (result: string | null) => {
    setAsking(false);
    pending.current?.(result);
    pending.current = null;
  };

  return (
    <Ctx.Provider value={{ name, ensure, change: () => void ask() }}>
      {children}
      {asking ? (
        <div className="modal-backdrop" role="dialog" aria-modal="true" aria-labelledby="reviewer-title">
          <form
            className="modal"
            onSubmit={(e) => {
              e.preventDefault();
              if (!draft.trim()) return;
              setName(draft);
              close(draft.trim());
            }}
          >
            <h2 id="reviewer-title">Who is reviewing?</h2>
            <p className="muted">Your name is saved with every review you make. It's remembered in this browser.</p>
            <input autoFocus value={draft} onChange={(e) => setDraft(e.target.value)} placeholder="Your name" aria-label="Your name" maxLength={100} />
            <div className="modal-actions">
              <button type="button" className="btn btn-ghost" onClick={() => close(null)}>
                Cancel
              </button>
              <button type="submit" className="btn btn-primary" disabled={!draft.trim()}>
                Continue
              </button>
            </div>
          </form>
        </div>
      ) : null}
    </Ctx.Provider>
  );
}
