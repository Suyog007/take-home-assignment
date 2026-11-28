import type { ExtractionDto } from "@lomi/core";
import { extractionNotice } from "../logic.js";

export function ExtractionNotice(props: { extraction: ExtractionDto; isCurrent: boolean; onRetry?: () => void; retrying?: boolean }) {
  const notice = extractionNotice(props.extraction, props.isCurrent);
  if (!notice) return null;
  return (
    <div className={`notice notice-${notice.tone}`} role={notice.tone === "error" ? "alert" : "status"}>
      <div>
        <strong>{notice.title}</strong>
        {notice.detail ? <div className="notice-detail">{notice.detail}</div> : null}
      </div>
      {notice.canRetry && props.onRetry ? (
        <button className="btn" onClick={props.onRetry} disabled={props.retrying}>
          {props.retrying ? "Retrying…" : "Retry"}
        </button>
      ) : null}
    </div>
  );
}
