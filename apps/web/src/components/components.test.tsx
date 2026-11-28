import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { doc, extraction, review, value } from "../__tests__/fixtures.js";
import { ReviewCooldownProvider, SETTLE_MS } from "./ReviewCooldown.js";
import { ReviewNoticesBanner, ReviewNoticesProvider, useReviewNotices } from "./ReviewNotices.js";
import { ReviewerProvider } from "./ReviewerProvider.js";
import { UploadDialog } from "./UploadDialog.js";
import { ValueCard } from "./ValueCard.js";

function wrap(ui: ReactNode) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <ReviewerProvider>{ui}</ReviewerProvider>
    </QueryClientProvider>,
  );
}

const card = (v: ReturnType<typeof value>, readOnly = false) => (
  <ValueCard value={v} documentId="doc-1" versionNumber={2} readOnly={readOnly} selected={false} onSelect={() => undefined} onVersionNotReviewable={() => undefined} />
);

beforeEach(() => localStorage.setItem("lomi.reviewer", "ana"));
afterEach(() => {
  localStorage.clear();
  vi.unstubAllGlobals();
});

describe("ValueCard", () => {
  it("a gap shows its reason and gap-specific actions", () => {
    wrap(card(value("median_household_income", { isGap: true, rawValue: null, normalizedValue: null, evidence: null, gapReason: "not found in document: The report does not state it." })));
    expect(screen.getByText("GAP")).toBeInTheDocument();
    expect(screen.getByText("not found in document: The report does not state it.")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Confirm not in document" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Fill in…" })).toBeInTheDocument();
  });

  it("a changed value shows the previous value and who reviewed it", () => {
    wrap(
      card(
        value("total_amount", {
          fieldType: "money", rawValue: "$6,126.45", normalizedValue: "6126.45", currency: "USD", carryOverResult: "evidence_changed",
          previous: { valueId: "p", versionNumber: 1, isGap: false, rawValue: "$5,230.29", normalizedValue: "5230.29", currency: "USD", evidence: "Total Due: $5,230.29", gapReason: null, latestReview: review({ reviewer: "ana", note: "checked against the PDF" }) },
        }),
      ),
    );
    expect(screen.getByText("CHANGED since v1")).toBeInTheDocument();
    expect(screen.getByText(/5,230\.29 USD/)).toBeInTheDocument();
    expect(screen.getByText(/approved by ana/)).toBeInTheDocument();
    expect(screen.getByText(/6,126\.45 USD/)).toBeInTheDocument();
    expect(screen.getByText(/from “\$6,126\.45”/)).toBeInTheDocument(); // raw differs → shown
  });

  it("a corrected value shows the correction as the headline and the extraction as secondary", () => {
    wrap(
      card(
        value("total_amount", {
          fieldType: "money", rawValue: "$6,126.45", normalizedValue: "6126.45", currency: "USD", bucket: "corrected",
          latestReview: review({ decision: "corrected", correctedValue: "6100.00", correctedCurrency: "USD", reviewer: "ana" }),
        }),
      ),
    );
    const headline = screen.getByText("6,100.00 USD");
    expect(headline).toHaveClass("value-corrected");
    expect(screen.getByText("extracted:").parentElement).toHaveClass("value-secondary");
    expect(screen.getByText(/6,126\.45 USD/)).toBeInTheDocument();
  });

  it("approving a corrected value needs an explicit confirmation that names both values", async () => {
    const fetchMock = vi.fn(() => Promise.resolve(new Response(JSON.stringify({}), { status: 201 })));
    vi.stubGlobal("fetch", fetchMock);
    wrap(
      card(
        value("total_amount", {
          fieldType: "money", normalizedValue: "6126.45", currency: "USD", bucket: "corrected",
          latestReview: review({ decision: "corrected", correctedValue: "6100.00", correctedCurrency: "USD", reviewer: "ana" }),
        }),
      ),
    );
    expect(screen.queryByRole("button", { name: "Approve again" })).toBeNull();
    await userEvent.click(screen.getByRole("button", { name: "Approve extracted value…" }));
    expect(fetchMock).not.toHaveBeenCalled();
    expect(screen.getByRole("alertdialog")).toHaveTextContent("brings back the extracted value 6,126.45 USD instead of the correction 6,100.00 USD by ana");

    await userEvent.click(screen.getByRole("button", { name: "Keep correction" }));
    expect(fetchMock).not.toHaveBeenCalled();

    await userEvent.click(screen.getByRole("button", { name: "Approve extracted value…" }));
    await userEvent.click(screen.getByRole("button", { name: "Replace correction" }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
  });

  it("warns before saving a fractional term (but still allows it)", async () => {
    wrap(card(value("term_months", { fieldType: "number", rawValue: "twenty-four (24)", normalizedValue: "24" })));
    await userEvent.click(screen.getByRole("button", { name: "Correct…" }));
    const input = screen.getByLabelText("Correct value");
    await userEvent.clear(input);
    await userEvent.type(input, "1.5");
    expect(screen.getByText(/not a whole number/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Save anyway" })).toBeEnabled();
    await userEvent.clear(input);
    await userEvent.type(input, "36");
    expect(screen.queryByText(/not a whole number/)).toBeNull();
    expect(screen.getByRole("button", { name: "Save correction" })).toBeInTheDocument();
  });

  it("hides the raw value when it's the same as the shown value", () => {
    wrap(card(value("issue_date", { fieldType: "date", rawValue: "2025-09-14", normalizedValue: "2025-09-14" })));
    expect(screen.queryByText(/from “/)).toBeNull();
  });

  it("a carried-over value is marked as such and can still be approved or corrected", () => {
    wrap(card(value("vendor_name", { bucket: "carried_over", latestReview: review({ origin: "carried_over", reviewer: "ana" }), previous: { valueId: "p", versionNumber: 1, isGap: false, rawValue: "x", normalizedValue: "x", currency: null, evidence: "x", gapReason: null, latestReview: null } })));
    expect(screen.getByText("carried from v1")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Approve again" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Correct…" })).toBeInTheDocument();
  });

  it("an older (read-only) version has no review actions", () => {
    wrap(card(value("invoice_number"), true));
    expect(screen.queryByRole("button", { name: "Approve" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Correct…" })).toBeNull();
  });

  it("a 409 reloads and says who reviewed it — and the notice survives the card moving to another section", async () => {
    const fetchMock = vi.fn((url: string, init?: RequestInit) => {
      if (init?.method === "POST") {
        return Promise.resolve(new Response(JSON.stringify({ error: { code: "stale_review", message: "stale", details: { latestReviewId: "r-ben" } } }), { status: 409 }));
      }
      // GET /documents/doc-1/versions/2 — the reloaded version: Ben approved it, so it's no longer pending.
      expect(url).toBe("/api/documents/doc-1/versions/2");
      return Promise.resolve(
        new Response(JSON.stringify({ values: [value("total_amount", { bucket: "approved", latestReview: review({ id: "r-ben", reviewer: "ben" }) })] }), { status: 200 }),
      );
    });
    vi.stubGlobal("fetch", fetchMock);

    const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
    const page = (withCard: boolean) => (
      <QueryClientProvider client={client}>
        <ReviewerProvider>
          <ReviewNoticesProvider>
            <ReviewNoticesBanner />
            {withCard ? card(value("total_amount")) : null}
          </ReviewNoticesProvider>
        </ReviewerProvider>
      </QueryClientProvider>
    );
    const { rerender } = render(page(true));
    await userEvent.click(screen.getByRole("button", { name: "Approve" }));

    const text = "Someone else reviewed total amount just now (approved by ben). Check it and review again if needed.";
    expect(await screen.findByRole("alert")).toHaveTextContent(text);
    const post = fetchMock.mock.calls.find(([, init]) => init?.method === "POST");
    const sent = post?.[1]?.body;
    expect(typeof sent).toBe("string");
    expect(JSON.parse(sent as string)).toMatchObject({ decision: "approved", reviewer: "ana", basedOnReviewId: null });

    // The value moved to a collapsed section: its card is gone, the notice stays.
    rerender(page(false));
    expect(screen.getByRole("alert")).toHaveTextContent(text);
    await userEvent.click(screen.getByRole("button", { name: "Dismiss" }));
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("clears the notices when the document changes", async () => {
    const Show = () => {
      const { show } = useReviewNotices();
      return <button onClick={() => show({ valueId: "v1", text: "Someone else reviewed this." })}>conflict</button>;
    };
    const page = (scope: string) => (
      <ReviewNoticesProvider scope={scope}>
        <ReviewNoticesBanner />
        <Show />
      </ReviewNoticesProvider>
    );
    const { rerender } = render(page("doc-1"));
    await userEvent.click(screen.getByRole("button", { name: "conflict" }));
    expect(screen.getByRole("alert")).toHaveTextContent("Someone else reviewed this.");

    rerender(page("doc-1"));
    expect(screen.getByRole("alert")).toBeInTheDocument();

    rerender(page("doc-2"));
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("asks for the reviewer name once, then remembers it", async () => {
    localStorage.clear();
    vi.stubGlobal("fetch", vi.fn(() => Promise.resolve(new Response(JSON.stringify({}), { status: 201 }))));
    wrap(card(value("invoice_number")));
    await userEvent.click(screen.getByRole("button", { name: "Approve" }));
    await userEvent.type(await screen.findByLabelText("Your name"), "Dana");
    await userEvent.click(screen.getByRole("button", { name: "Continue" }));
    await waitFor(() => expect(localStorage.getItem("lomi.reviewer")).toBe("Dana"));
  });
});

describe("review cooldown (no double-approve when cards move)", () => {
  it("after one approval, the other cards' buttons are disabled until the list has settled", async () => {
    vi.stubGlobal("fetch", vi.fn(() => Promise.resolve(new Response(JSON.stringify({}), { status: 201 }))));
    wrap(
      <ReviewCooldownProvider>
        {card(value("invoice_number"))}
        {card(value("issue_date"))}
      </ReviewCooldownProvider>,
    );
    const [first, second] = screen.getAllByRole("button", { name: "Approve" });
    await userEvent.click(first!);
    expect(second).toBeDisabled();
    await waitFor(() => expect(second).toBeEnabled(), { timeout: SETTLE_MS + 1_000 });
  });
});

describe("UploadDialog (new version)", () => {
  it("warns that uploading supersedes a version that is still extracting", () => {
    const d = doc("doc-1", { status: "extracting" });
    d.currentVersion = { ...d.currentVersion, versionNumber: 2, extraction: extraction({ status: "extracting" }) };
    wrap(<UploadDialog mode="version" document={d} onClose={() => undefined} onUploaded={() => undefined} />);
    expect(screen.getByText("Version 2 is still extracting.")).toBeInTheDocument();
    expect(screen.getByText(/supersedes it/)).toBeInTheDocument();
  });

  it("no warning when the current version is done", () => {
    wrap(<UploadDialog mode="version" document={doc("doc-1")} onClose={() => undefined} onUploaded={() => undefined} />);
    expect(screen.queryByText(/supersedes/)).toBeNull();
  });
});
