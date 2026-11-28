import type { ExtractionStatus } from "@lomi/core";

const LABEL: Record<ExtractionStatus, string> = {
  queued: "queued",
  extracting: "extracting",
  extracted: "extracted",
  failed: "failed",
  superseded: "superseded",
};

export function StatusBadge({ status, heartbeatLost = false }: { status: ExtractionStatus; heartbeatLost?: boolean }) {
  return (
    <span className={`badge status-${status}${heartbeatLost ? " status-lost" : ""}`}>
      {status === "extracting" || status === "queued" ? <span className="spinner" aria-hidden /> : null}
      {heartbeatLost ? "recovering" : LABEL[status]}
    </span>
  );
}

export function FakeBadge() {
  return (
    <span className="badge fake" title="Produced by the fake LLM provider (LLM_PROVIDER=fake), not a real model">
      FAKE
    </span>
  );
}
