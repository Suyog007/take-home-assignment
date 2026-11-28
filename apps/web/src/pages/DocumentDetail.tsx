import type { ValueWithHistoryDto } from "@lomi/core";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useMemo, useState } from "react";
import { Link, useParams, useSearchParams } from "react-router";
import { api } from "../api.js";
import { DocumentText } from "../components/DocumentText.js";
import { ExtractionNotice } from "../components/ExtractionNotice.js";
import { ReviewCooldownProvider } from "../components/ReviewCooldown.js";
import { ReviewNoticesBanner, ReviewNoticesProvider } from "../components/ReviewNotices.js";
import { ProgressBar } from "../components/ProgressBar.js";
import { FakeBadge, StatusBadge } from "../components/StatusBadge.js";
import { UploadDialog } from "../components/UploadDialog.js";
import { ValueCard } from "../components/ValueCard.js";
import { timeAgo } from "../format.js";
import { isActive, sections, type Section } from "../logic.js";

// Display order: gaps first — they're short and easy to miss below a list of values.
const SECTION_TITLE: Record<Section, string> = {
  gaps: "Gaps — not found in the document",
  needsReview: "Needs review",
  carriedOver: "Carried over (evidence unchanged)",
  reviewed: "Reviewed",
};
/** On a read-only version nothing can be acted on, so unreviewed values get a neutral title instead of "Needs review". */
const READ_ONLY_TITLE: Partial<Record<Section, string>> = { needsReview: "Not reviewed" };
/** Pending sections are always open; settled ones start collapsed. */
const COLLAPSED_BY_DEFAULT: Record<Section, boolean> = { needsReview: false, gaps: false, carriedOver: true, reviewed: true };

export function DocumentDetail() {
  const { id } = useParams();
  return (
    <ReviewCooldownProvider>
      <ReviewNoticesProvider scope={id}>
        <DocumentDetailPage />
      </ReviewNoticesProvider>
    </ReviewCooldownProvider>
  );
}

function DocumentDetailPage() {
  const { id = "" } = useParams();
  const [search, setSearch] = useSearchParams();
  const queryClient = useQueryClient();
  const [selected, setSelected] = useState<string | null>(null);
  const [uploading, setUploading] = useState(false);

  const doc = useQuery({
    queryKey: ["document", id],
    queryFn: () => api.getDocument(id),
    refetchInterval: (q) => (q.state.data && isActive(q.state.data.status) ? 2_000 : false),
  });
  const versions = useQuery({
    queryKey: ["versions", id],
    queryFn: () => api.listVersions(id),
    refetchInterval: (q) => (q.state.data?.some((v) => isActive(v.extraction.status)) ? 2_000 : false),
  });

  // Default view: the version under review (latest extracted), else the current one.
  const requested = Number(search.get("v")) || null;
  const versionNumber = requested ?? doc.data?.reviewableVersionNumber ?? doc.data?.currentVersion.versionNumber ?? null;

  const version = useQuery({
    queryKey: ["version", id, versionNumber],
    queryFn: () => api.getVersion(id, versionNumber ?? 1),
    enabled: versionNumber !== null,
    refetchInterval: (q) => (q.state.data && isActive(q.state.data.extraction.status) ? 2_000 : false),
  });

  const retry = useMutation({
    mutationFn: () => api.retry(id),
    onSuccess: () => queryClient.invalidateQueries(),
  });

  const grouped = useMemo(() => sections(version.data?.values ?? []), [version.data]);
  const ranges = useMemo(
    () =>
      (version.data?.values ?? []).flatMap((v) =>
        v.evidenceStart !== null && v.evidenceEnd !== null ? [{ valueId: v.id, start: v.evidenceStart, end: v.evidenceEnd }] : [],
      ),
    [version.data],
  );

  if (doc.isPending) return <main className="page"><p className="muted">Loading…</p></main>;
  if (doc.error) {
    return (
      <main className="page">
        <Link to="/">← Documents</Link>
        <div className="notice notice-error">Could not load this document: {doc.error.message}</div>
      </main>
    );
  }

  const d = doc.data;
  const v = version.data;
  const current = d.currentVersion;
  const viewingCurrent = versionNumber === current.versionNumber;
  const readOnly = !v?.reviewable;
  // e.g. /documents/x?v=99 — say so instead of showing an empty page.
  const versionMissing =
    versionNumber !== null && versions.data !== undefined && !versions.data.some((ver) => ver.versionNumber === versionNumber);
  const selectVersion = (n: number | null) => {
    setSelected(null);
    setSearch(n === null ? {} : { v: String(n) });
  };

  return (
    <main className="page">
      <div className="page-head">
        <div>
          <Link to="/" className="back">
            ← Documents
          </Link>
          <h1>{d.title}</h1>
        </div>
        <button className="btn" onClick={() => setUploading(true)}>
          Upload new version
        </button>
      </div>

      <div className="detail-meta">
        <label>
          Version{" "}
          <select value={versionNumber ?? ""} onChange={(e) => selectVersion(Number(e.target.value))} aria-label="Version">
            {versionMissing ? (
              <option value={versionNumber ?? ""} disabled>
                v{versionNumber} — not found
              </option>
            ) : null}
            {(versions.data ?? []).slice().reverse().map((ver) => (
              <option key={ver.versionNumber} value={ver.versionNumber}>
                v{ver.versionNumber}
                {ver.versionNumber === current.versionNumber ? " (current)" : ""} — {ver.extraction.status}
                {ver.versionNumber === d.reviewableVersionNumber ? ", under review" : ""}
              </option>
            ))}
          </select>
        </label>
        {v ? (
          <>
            <StatusBadge status={v.extraction.status} heartbeatLost={v.extraction.heartbeatLost} />
            {v.extraction.model ? <span className="muted">{v.extraction.model}</span> : null}
            {v.extraction.isFake ? <FakeBadge /> : null}
            {v.extraction.finishedAt ? <span className="muted">· {timeAgo(v.extraction.finishedAt)}</span> : null}
          </>
        ) : null}
        {v?.reviewable ? <ProgressBar progress={d.progress} /> : null}
      </div>

      {versionMissing || version.error ? (
        <div className="notice notice-error" role="alert">
          <div>
            <strong>Version {versionNumber} {versionMissing ? "doesn't exist" : "couldn't be loaded"}.</strong>{" "}
            {version.error && !versionMissing ? `${version.error.message}. ` : ""}
            <button className="link" onClick={() => selectVersion(null)}>
              Go to the version under review
            </button>
          </div>
        </div>
      ) : null}

      {/* The current version is still being worked on while an older one is under review. */}
      {!viewingCurrent && isActive(current.extraction.status) ? (
        <div className="notice notice-info" role="status">
          <div>
            <strong>v{current.versionNumber} is {current.extraction.status}.</strong>{" "}
            You can keep reviewing v{versionNumber}; when v{current.versionNumber} is extracted, reviews whose evidence didn't change carry over.
          </div>
        </div>
      ) : null}
      {!viewingCurrent && current.extraction.status === "failed" ? (
        <ExtractionNotice extraction={current.extraction} isCurrent onRetry={() => retry.mutate()} retrying={retry.isPending} />
      ) : null}
      {v ? <ExtractionNotice extraction={v.extraction} isCurrent={viewingCurrent} onRetry={() => retry.mutate()} retrying={retry.isPending} /> : null}
      {v && readOnly && v.extraction.status === "extracted" ? (
        <div className="notice notice-info" role="status">
          <div>
            <strong>Viewing v{v.versionNumber} — read-only.</strong> Only the latest extracted version (v{d.reviewableVersionNumber}) can be reviewed.{" "}
            <button className="link" onClick={() => selectVersion(d.reviewableVersionNumber)}>
              Go to v{d.reviewableVersionNumber}
            </button>
          </div>
        </div>
      ) : null}

      {/* The text is shown whenever the PDF was parsed, even if the LLM step failed. */}
      {v && (v.values.length > 0 || v.parsedText) ? (
        <div className="detail-grid">
          <div className="values">
            <ReviewNoticesBanner />
            {v.values.length === 0 ? (
              <p className="muted">
                {isActive(v.extraction.status)
                  ? "Extracting… values appear here as soon as the model's answer has been verified."
                  : "No values for this version — the PDF was parsed, but extraction didn't produce values."}
              </p>
            ) : null}
            {(Object.keys(SECTION_TITLE) as Section[]).map((s) =>
              grouped[s].length > 0 ? (
                // Keyed by version so each version starts with its own default open/closed state.
                <ValueSection key={`${v.versionNumber}-${s}`} section={s} values={grouped[s]} readOnly={readOnly}>
                  {(value) => (
                    <ValueCard
                      key={value.id}
                      value={value}
                      documentId={id}
                      versionNumber={v.versionNumber}
                      readOnly={readOnly}
                      selected={selected === value.id}
                      onSelect={() => setSelected(value.id)}
                      onVersionNotReviewable={(n) => selectVersion(n)}
                    />
                  )}
                </ValueSection>
              ) : null,
            )}
          </div>
          <aside className="text-panel">
            <h2>
              Document text <span className="muted">(v{v.versionNumber}, {v.parserName} {v.parserVersion})</span>
            </h2>
            {v.parsedText ? <DocumentText text={v.parsedText} ranges={ranges} selectedId={selected} onSelect={setSelected} /> : null}
          </aside>
        </div>
      ) : null}

      {uploading ? (
        <UploadDialog mode="version" document={d} onClose={() => setUploading(false)} onUploaded={() => { setUploading(false); selectVersion(null); }} />
      ) : null}
    </main>
  );
}

function ValueSection(props: {
  section: Section;
  values: ValueWithHistoryDto[];
  readOnly: boolean;
  children: (v: ValueWithHistoryDto) => React.ReactNode;
}) {
  // On a read-only version there's nothing to act on, so nothing is hidden.
  const [collapsed, setCollapsed] = useState(!props.readOnly && COLLAPSED_BY_DEFAULT[props.section]);
  return (
    <section className={`value-section section-${props.section}${props.readOnly ? " section-readonly" : ""}`}>
      <h2>
        <button className="section-toggle" onClick={() => setCollapsed(!collapsed)} aria-expanded={!collapsed}>
          {collapsed ? "▸" : "▾"} {(props.readOnly && READ_ONLY_TITLE[props.section]) || SECTION_TITLE[props.section]} <span className="count">{props.values.length}</span>
        </button>
      </h2>
      {collapsed ? null : props.values.map(props.children)}
    </section>
  );
}
