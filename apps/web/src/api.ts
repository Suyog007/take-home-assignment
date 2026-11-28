// Thin client for the API (served at /api by nginx in Docker, by Vite's proxy in dev).
import type {
  ApiError,
  DocumentDetailDto,
  DocumentSummaryDto,
  DocumentType,
  ReviewAcceptedDto,
  ReviewRequestDto,
  RetryAcceptedDto,
  UploadAcceptedDto,
  VersionDetailDto,
  VersionSummaryDto,
} from "@lomi/core";

export class ApiRequestError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly details?: unknown,
  ) {
    super(message);
  }
}

const BASE = "/api";

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(`${BASE}${path}`, init);
  if (res.ok) return (await res.json()) as T;
  let body: Partial<ApiError> = {};
  try {
    body = (await res.json()) as ApiError;
  } catch {
    // not JSON (e.g. nginx error page)
  }
  throw new ApiRequestError(res.status, body.error?.code ?? "http_error", body.error?.message ?? `HTTP ${res.status}`, body.error?.details);
}

const json = (body: unknown): RequestInit => ({ method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

export const api = {
  listDocuments: () => request<DocumentSummaryDto[]>("/documents"),
  getDocument: (id: string) => request<DocumentDetailDto>(`/documents/${encodeURIComponent(id)}`),
  listVersions: (id: string) => request<VersionSummaryDto[]>(`/documents/${encodeURIComponent(id)}/versions`),
  getVersion: (id: string, n: number) => request<VersionDetailDto>(`/documents/${encodeURIComponent(id)}/versions/${n}`),
  retry: (id: string) => request<RetryAcceptedDto>(`/documents/${encodeURIComponent(id)}/retry`, { method: "POST" }),
  review: (valueId: string, body: ReviewRequestDto) => request<ReviewAcceptedDto>(`/values/${valueId}/review`, json(body)),
  uploadDocument: (type: DocumentType, file: File, title?: string) => {
    const form = new FormData();
    form.set("type", type);
    if (title) form.set("title", title);
    form.set("file", file);
    return request<UploadAcceptedDto>("/documents", { method: "POST", body: form });
  },
  uploadVersion: (id: string, file: File) => {
    const form = new FormData();
    form.set("file", file);
    return request<UploadAcceptedDto>(`/documents/${encodeURIComponent(id)}/versions`, { method: "POST", body: form });
  },
};
