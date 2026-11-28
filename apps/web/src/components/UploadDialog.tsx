// Upload a new document, or a new version of an existing one.
import { DOCUMENT_TYPES, type DocumentSummaryDto, type DocumentType, type UploadAcceptedDto } from "@lomi/core";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { api, ApiRequestError } from "../api.js";
import { isActive } from "../logic.js";

const TYPE_LABEL: Record<DocumentType, string> = { invoice: "Invoice", lease: "Lease", market_report: "Market report" };

type Props = { onClose: () => void; onUploaded: (result: UploadAcceptedDto) => void } & (
  | { mode: "document" }
  | { mode: "version"; document: DocumentSummaryDto }
);

export function UploadDialog(props: Props) {
  const queryClient = useQueryClient();
  const [type, setType] = useState<DocumentType>("invoice");
  const [title, setTitle] = useState("");
  const [file, setFile] = useState<File | null>(null);

  const upload = useMutation({
    mutationFn: () => {
      if (!file) throw new Error("choose a PDF");
      return props.mode === "document" ? api.uploadDocument(type, file, title.trim() || undefined) : api.uploadVersion(props.document.id, file);
    },
    onSuccess: async (result) => {
      await queryClient.invalidateQueries();
      props.onUploaded(result);
    },
  });

  const current = props.mode === "version" ? props.document.currentVersion : null;
  const willSupersede = current !== null && isActive(current.extraction.status);
  const error = upload.error instanceof ApiRequestError ? upload.error.message : upload.error?.message;

  return (
    <div className="modal-backdrop" role="dialog" aria-modal="true" aria-labelledby="upload-title">
      <form
        className="modal"
        onSubmit={(e) => {
          e.preventDefault();
          upload.mutate();
        }}
      >
        <h2 id="upload-title">{props.mode === "document" ? "Upload a document" : `New version of “${props.document.title}”`}</h2>

        {props.mode === "document" ? (
          <>
            <label>
              Type
              <select value={type} onChange={(e) => setType(e.target.value as DocumentType)}>
                {DOCUMENT_TYPES.map((t) => (
                  <option key={t} value={t}>
                    {TYPE_LABEL[t]}
                  </option>
                ))}
              </select>
            </label>
            <label>
              Title <span className="muted">(optional, defaults to the file name)</span>
              <input value={title} onChange={(e) => setTitle(e.target.value)} maxLength={200} />
            </label>
          </>
        ) : (
          <p className="muted">
            It becomes version {(current?.versionNumber ?? 0) + 1}. Reviews whose evidence didn't change carry over; changed values come back for review.
          </p>
        )}

        {willSupersede && current ? (
          <div className="notice notice-warn" role="status">
            <div>
              <strong>Version {current.versionNumber} is still {current.extraction.status}.</strong>
              <div className="notice-detail">
                Uploading supersedes it: the new file becomes the current version immediately.{" "}
                {current.extraction.status === "queued"
                  ? `v${current.versionNumber} will not be extracted.`
                  : `v${current.versionNumber} will finish as history, but won't be reviewable.`}
              </div>
            </div>
          </div>
        ) : null}

        <label>
          PDF file
          <input type="file" accept="application/pdf,.pdf" onChange={(e) => setFile(e.target.files?.[0] ?? null)} aria-label="PDF file" />
        </label>

        {error ? (
          <div className="notice notice-error" role="alert">
            {error}
          </div>
        ) : null}

        <div className="modal-actions">
          <button type="button" className="btn btn-ghost" onClick={props.onClose}>
            Cancel
          </button>
          <button type="submit" className="btn btn-primary" disabled={!file || upload.isPending}>
            {upload.isPending ? "Uploading…" : "Upload"}
          </button>
        </div>
      </form>
    </div>
  );
}
