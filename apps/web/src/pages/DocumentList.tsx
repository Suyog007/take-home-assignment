import type { DocumentSummaryDto } from "@lomi/core";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { Link, useNavigate } from "react-router";
import { api } from "../api.js";
import { ProgressBar } from "../components/ProgressBar.js";
import { FakeBadge, StatusBadge } from "../components/StatusBadge.js";
import { UploadDialog } from "../components/UploadDialog.js";
import { groupDocuments, isActive, type ListGroup } from "../logic.js";

const GROUP_TITLE: Record<ListGroup, string> = { attention: "Needs attention", progress: "In progress", done: "Done" };
const TYPE_LABEL = { invoice: "invoice", lease: "lease", market_report: "market report" } as const;

export function DocumentList() {
  const navigate = useNavigate();
  const [uploading, setUploading] = useState(false);
  const docs = useQuery({
    queryKey: ["documents"],
    queryFn: api.listDocuments,
    // Poll only while something is queued or extracting.
    refetchInterval: (q) => (q.state.data?.some((d) => isActive(d.status)) ? 2_000 : false),
  });

  return (
    <main className="page">
      <div className="page-head">
        <h1>Documents</h1>
        <button className="btn btn-primary" onClick={() => setUploading(true)}>
          + Upload document
        </button>
      </div>

      {docs.isPending ? <p className="muted">Loading…</p> : null}
      {docs.error ? <div className="notice notice-error">Could not load documents: {docs.error.message}</div> : null}
      {docs.data?.length === 0 ? <p className="muted">No documents yet. Upload one to start.</p> : null}

      {docs.data
        ? (Object.entries(groupDocuments(docs.data)) as [ListGroup, DocumentSummaryDto[]][])
            .filter(([, list]) => list.length > 0)
            .map(([group, list]) => (
              <section key={group} className={`doc-group group-${group}`}>
                <h2>
                  {GROUP_TITLE[group]} <span className="count">{list.length}</span>
                </h2>
                <ul className="doc-list">
                  {list.map((d) => (
                    <DocumentRow key={d.id} doc={d} />
                  ))}
                </ul>
              </section>
            ))
        : null}

      {uploading ? <UploadDialog mode="document" onClose={() => setUploading(false)} onUploaded={(r) => void navigate(`/documents/${encodeURIComponent(r.documentId)}`)} /> : null}
    </main>
  );
}

function DocumentRow({ doc }: { doc: DocumentSummaryDto }) {
  const queryClient = useQueryClient();
  const retry = useMutation({ mutationFn: () => api.retry(doc.id), onSuccess: () => queryClient.invalidateQueries({ queryKey: ["documents"] }) });
  const e = doc.currentVersion.extraction;
  return (
    <li className="doc-row">
      <Link to={`/documents/${encodeURIComponent(doc.id)}`} className="doc-main">
        <span className="doc-title">{doc.title}</span>
        <span className="muted">
          {TYPE_LABEL[doc.type]} · v{doc.currentVersion.versionNumber}
          {doc.reviewableVersionNumber !== null && doc.reviewableVersionNumber !== doc.currentVersion.versionNumber
            ? ` (reviewing v${doc.reviewableVersionNumber})`
            : ""}
        </span>
      </Link>
      <div className="doc-status">
        <StatusBadge status={doc.status} heartbeatLost={e.heartbeatLost} />
        {e.isFake ? <FakeBadge /> : null}
        {doc.status === "extracting" ? <span className="muted">attempt {e.attempt} of {e.maxAttempts}</span> : null}
      </div>
      <div className="doc-progress">
        <ProgressBar progress={doc.progress} />
        {doc.progress.carriedOver > 0 ? <span className="muted small">{doc.progress.carriedOver} carried over</span> : null}
      </div>
      {doc.status === "failed" ? (
        <div className="doc-error">
          <span className="error-text">{e.lastError}</span>
          <button className="btn btn-small" onClick={() => retry.mutate()} disabled={retry.isPending}>
            {retry.isPending ? "Retrying…" : "Retry"}
          </button>
        </div>
      ) : null}
      {e.heartbeatLost ? <div className="doc-error warn-text">⚠ Worker heartbeat lost, recovering…</div> : null}
    </li>
  );
}
