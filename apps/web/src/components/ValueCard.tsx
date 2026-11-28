// One extracted value: the value, its quote, what changed, who reviewed it — and,
// on the reviewable version, approve / correct with an optional note.
import type { ReviewDto, ValueWithHistoryDto } from "@lomi/core";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { api, ApiRequestError } from "../api.js";
import { correctionWarning, fieldLabel, formatValue, rawIfDifferent } from "../format.js";
import { isChanged } from "../logic.js";
import { useReviewCooldown } from "./ReviewCooldown.js";
import { useReviewNotices } from "./ReviewNotices.js";
import { useReviewerApi } from "./ReviewerProvider.js";

interface Props {
  value: ValueWithHistoryDto;
  documentId: string;
  versionNumber: number;
  readOnly: boolean;
  selected: boolean;
  onSelect: () => void;
  /** Called after a 409 says this version is no longer reviewable. */
  onVersionNotReviewable: (reviewableVersionNumber: number | null) => void;
}

export function describeReview(r: ReviewDto, fieldType: ValueWithHistoryDto["fieldType"], isGap: boolean): string {
  const what =
    r.decision === "corrected"
      ? `corrected to ${formatValue(fieldType, r.correctedValue, r.correctedCurrency)}`
      : isGap
        ? "confirmed not in the document"
        : "approved";
  return `${what} by ${r.reviewer}`;
}

export function ValueCard({ value: v, documentId, versionNumber, readOnly, selected, onSelect, onVersionNotReviewable }: Props) {
  const queryClient = useQueryClient();
  const reviewer = useReviewerApi();
  const cooldown = useReviewCooldown();
  const notices = useReviewNotices();
  const [mode, setMode] = useState<"idle" | "correct" | "confirmReplace">("idle");
  const [showNote, setShowNote] = useState(false);
  const [note, setNote] = useState("");
  const [corrected, setCorrected] = useState(v.normalizedValue ?? "");
  const [message, setMessage] = useState<{ tone: "warn" | "error"; text: string } | null>(null);

  const versionKey = ["version", documentId, versionNumber] as const;

  const review = useMutation({
    mutationFn: async (decision: "approved" | "corrected") => {
      const name = await reviewer.ensure();
      if (!name) throw new Error("cancelled");
      cooldown.hold();
      return api.review(v.id, {
        decision,
        reviewer: name,
        note: note.trim() || null,
        correctedValue: decision === "corrected" ? corrected : null,
        basedOnReviewId: v.latestReview?.id ?? null,
      });
    },
    onSuccess: async () => {
      setMode("idle");
      setShowNote(false);
      setNote("");
      setMessage(null);
      notices.dismiss(v.id);
      await queryClient.invalidateQueries({ queryKey: ["documents"] });
      await queryClient.invalidateQueries({ queryKey: ["document", documentId] });
      await queryClient.invalidateQueries({ queryKey: versionKey });
      // The list has re-rendered (cards moved); keep buttons off a moment longer.
      cooldown.releaseSoon();
    },
    onError: async (err) => {
      cooldown.releaseSoon();
      if (err.message === "cancelled") return;
      if (err instanceof ApiRequestError && err.code === "stale_review") {
        // Someone else got there first: reload this value and say who.
        const fresh = await queryClient.fetchQuery({ queryKey: versionKey, queryFn: () => api.getVersion(documentId, versionNumber), staleTime: 0 });
        const latest = fresh.values.find((x) => x.id === v.id)?.latestReview;
        setMode("idle");
        // Page-level: the reload usually moves this value to another section (new card).
        notices.show({
          valueId: v.id,
          text: `Someone else reviewed ${fieldLabel(v.fieldName)} just now${latest ? ` (${describeReview(latest, v.fieldType, v.isGap)})` : ""}. Check it and review again if needed.`,
        });
        await queryClient.invalidateQueries({ queryKey: ["document", documentId] });
        return;
      }
      if (err instanceof ApiRequestError && err.code === "version_not_reviewable") {
        const details = err.details as { reviewableVersionNumber?: number | null } | undefined;
        notices.show({ valueId: v.id, text: `A newer version was extracted, so this version is now read-only — your review of ${fieldLabel(v.fieldName)} wasn't saved. Review it on the newer version.` });
        await queryClient.invalidateQueries({ queryKey: ["document", documentId] });
        onVersionNotReviewable(details?.reviewableVersionNumber ?? null);
        return;
      }
      setMessage({ tone: "error", text: err.message });
    },
  });

  const raw = rawIfDifferent(v);
  const changed = isChanged(v);
  const carried = v.bucket === "carried_over";
  const correction = v.latestReview?.decision === "corrected" ? v.latestReview : null;
  const busy = review.isPending || cooldown.active;
  const warning = mode === "correct" ? correctionWarning(v.fieldType, corrected) : null;

  return (
    <article className={`card${selected ? " card-selected" : ""}${v.bucket === "pending" ? " card-pending" : ""}${carried ? " card-carried" : ""}`} aria-label={fieldLabel(v.fieldName)}>
      <header className="card-head" onClick={onSelect}>
        <h3>{fieldLabel(v.fieldName)}</h3>
        <div className="chips">
          {v.isGap ? <span className="chip chip-gap">GAP</span> : null}
          {changed && v.previous ? <span className="chip chip-changed">CHANGED since v{v.previous.versionNumber}</span> : null}
          {carried ? <span className="chip chip-carried">carried from v{v.previous?.versionNumber ?? "?"}</span> : null}
          {v.bucket === "approved" ? <span className="chip chip-ok">reviewed</span> : null}
          {v.bucket === "corrected" ? <span className="chip chip-ok">corrected</span> : null}
        </div>
      </header>

      {/* The value that counts is the headline: a correction if there is one, else the extraction. */}
      {correction ? (
        <div className="value value-corrected" onClick={onSelect}>
          {formatValue(v.fieldType, correction.correctedValue, correction.correctedCurrency)}
          <span className="value-note">corrected by {correction.reviewer}</span>
        </div>
      ) : null}

      {v.isGap ? (
        <p className={correction ? "gap-reason secondary" : "gap-reason"}>{v.gapReason}</p>
      ) : (
        <div className="card-body" onClick={onSelect}>
          <div className={correction ? "value value-secondary" : "value"}>
            {correction ? <span className="muted">extracted: </span> : null}
            {formatValue(v.fieldType, v.normalizedValue, v.currency)}
            {raw ? <span className="raw"> from “{raw}”</span> : null}
          </div>
          <blockquote className="evidence">
            “{v.evidence}”{" "}
            <button type="button" className="link" onClick={onSelect}>
              show in text
            </button>
          </blockquote>
        </div>
      )}

      {changed && v.previous ? (
        <div className="previous">
          <span className="muted">was in v{v.previous.versionNumber}:</span>{" "}
          {v.previous.isGap ? "a gap" : formatValue(v.fieldType, v.previous.normalizedValue, v.previous.currency)}
          {v.previous.latestReview ? (
            <>
              {" · "}
              {describeReview(v.previous.latestReview, v.fieldType, v.previous.isGap)}
              {v.previous.latestReview.note ? <span className="muted"> · “{v.previous.latestReview.note}”</span> : null}
            </>
          ) : (
            <span className="muted"> · not reviewed</span>
          )}
        </div>
      ) : null}

      {v.latestReview ? (
        <div className="review-line">
          {v.latestReview.decision === "corrected" ? "✎ " : "✓ "}
          {describeReview(v.latestReview, v.fieldType, v.isGap)}
          {v.latestReview.note ? <span className="muted"> · “{v.latestReview.note}”</span> : null}
          {v.latestReview.origin === "carried_over" ? <span className="muted"> · carried over (evidence unchanged)</span> : null}
        </div>
      ) : null}

      {message ? (
        <div className={`notice notice-${message.tone}`} role="alert">
          {message.text}
        </div>
      ) : null}

      {readOnly ? null : mode === "confirmReplace" && correction ? (
        <div className="notice notice-warn confirm" role="alertdialog" aria-label="Replace the correction?">
          <div>
            <strong>Replace the correction?</strong>
            <div className="notice-detail">
              Approving brings back the extracted value {formatValue(v.fieldType, v.normalizedValue, v.currency)} instead of the correction{" "}
              {formatValue(v.fieldType, correction.correctedValue, correction.correctedCurrency)} by {correction.reviewer}. The correction stays in the history.
            </div>
          </div>
          <div className="actions">
            <button className="btn btn-primary" onClick={() => review.mutate("approved")} disabled={busy}>
              Replace correction
            </button>
            <button className="btn btn-ghost" onClick={() => setMode("idle")}>
              Keep correction
            </button>
          </div>
        </div>
      ) : mode === "correct" ? (
        <form
          className="correct-form"
          onSubmit={(e) => {
            e.preventDefault();
            review.mutate("corrected");
          }}
        >
          <label>
            {v.isGap ? "Value from the document" : "Correct value"}
            <input autoFocus value={corrected} onChange={(e) => setCorrected(e.target.value)} aria-label="Correct value" />
          </label>
          <label>
            Note <span className="muted">(optional)</span>
            <input value={note} onChange={(e) => setNote(e.target.value)} aria-label="Note" maxLength={2000} />
          </label>
          {warning ? (
            <div className="notice notice-warn" role="status">
              {warning}
            </div>
          ) : null}
          <div className="actions">
            <button type="submit" className="btn btn-primary" disabled={!corrected.trim() || busy}>
              {warning ? "Save anyway" : "Save correction"}
            </button>
            <button type="button" className="btn btn-ghost" onClick={() => setMode("idle")}>
              Cancel
            </button>
          </div>
        </form>
      ) : (
        <div className="actions">
          {correction ? (
            // Approving would replace the correction with the extracted value: never one click.
            <button className="btn" onClick={() => setMode("confirmReplace")} disabled={busy}>
              {v.isGap ? "Mark as not in document…" : "Approve extracted value…"}
            </button>
          ) : (
            <button className="btn btn-primary" onClick={() => review.mutate("approved")} disabled={busy}>
              {v.isGap ? "Confirm not in document" : v.bucket === "pending" ? "Approve" : "Approve again"}
            </button>
          )}
          <button className="btn" onClick={() => setMode("correct")} disabled={busy}>
            {v.isGap ? "Fill in…" : "Correct…"}
          </button>
          {showNote ? (
            <input className="note-input" value={note} onChange={(e) => setNote(e.target.value)} placeholder="Note (optional)" aria-label="Note" maxLength={2000} />
          ) : (
            <button type="button" className="link" onClick={() => setShowNote(true)}>
              + note
            </button>
          )}
        </div>
      )}
    </article>
  );
}

