import type { ProgressDto } from "@lomi/core";
import { reviewSummary } from "../logic.js";

export function ProgressBar({ progress }: { progress: ProgressDto }) {
  if (progress.versionNumber === null || progress.total === 0) return null;
  const done = progress.total - progress.pending;
  return (
    <div className="progress" title={`${done} of ${progress.total} reviewed`}>
      <div className="progress-track">
        <div className="progress-carried" style={{ width: `${(progress.carriedOver / progress.total) * 100}%` }} />
        <div className="progress-reviewed" style={{ width: `${((done - progress.carriedOver) / progress.total) * 100}%` }} />
      </div>
      <span className={progress.pending > 0 ? "progress-label attention" : "progress-label"}>{reviewSummary(progress)}</span>
    </div>
  );
}
