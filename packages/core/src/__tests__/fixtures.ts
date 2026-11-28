// Test-only. Real parsed text of the fixture PDFs (unpdf 2.2.2 snapshots in
// test/fixtures/; the worker's parser test keeps them honest) and realistic
// model outputs that follow the prompt's "quote the full labelled line" rule.
import { readFileSync } from "node:fs";
import path from "node:path";
import type { LlmOutput } from "../llm-output.js";

const dir = path.resolve(import.meta.dirname, "../../test/fixtures");

export type FixtureName = "invoice-001" | "invoice-001.v2" | "lease-excerpt-001" | "market-report-excerpt-001";

export function fixtureText(name: FixtureName): string {
  return readFileSync(path.join(dir, `${name}.txt`), "utf8");
}

const found = (raw_value: string, evidence: string) => ({ raw_value, evidence, gap_reason: null });
const gap = (gap_reason: string) => ({ raw_value: null, evidence: null, gap_reason });

export const invoiceV1Output: LlmOutput = {
  invoice_number: found("INV-2025-0847", "Invoice Number: INV-2025-0847"),
  issue_date: found("2025-09-14", "Issue Date: 2025-09-14"),
  due_date: found("2025-10-14", "Due Date: 2025-10-14"),
  vendor_name: found("MERIDIAN OFFICE SUPPLIES LLC", "MERIDIAN OFFICE SUPPLIES LLC"),
  total_amount: found("$5,230.29", "Total Due: $5,230.29"),
};

export const invoiceV2Output: LlmOutput = {
  invoice_number: found("INV-2025-0847", "Invoice Number: INV-2025-0847"),
  issue_date: found("2025-09-14", "Issue Date: 2025-09-14"),
  due_date: found("2025-11-13", "Due Date: 2025-11-13"),
  vendor_name: found("MERIDIAN OFFICE SUPPLIES LLC", "MERIDIAN OFFICE SUPPLIES LLC"),
  total_amount: found("$6,126.45", "Total Due: $6,126.45"),
};

export const leaseOutput: LlmOutput = {
  // Both of these quotes wrap across a line break in the PDF text.
  tenant_name: found("Dana Okafor", 'Harborview Residential LP ("Landlord") and Dana Okafor ("Tenant")'),
  monthly_rent: found("$2,350.00", "Tenant shall pay Landlord monthly rent of $2,350.00"),
  security_deposit: found("$3,525.00", "deposit with Landlord the sum of $3,525.00 as a security deposit"),
  lease_start: found("March 1, 2025", "commencing on March 1, 2025"),
  term_months: found("twenty-four (24)", "The initial term of this Lease shall be twenty-four (24) months"),
};

export const marketReportOutput: LlmOutput = {
  report_quarter: found("Q3 2025", "Reporting Period: Q3 2025"),
  market_area: found("Eastport-Harborview Submarket", "Market Area: Eastport-Harborview Submarket"),
  vacancy_rate: found("4.2%", "The overall vacancy rate declined to 4.2%"),
  average_rent_1br: found("$1,985", "Average asking rent for a one-bedroom unit reached $1,985 per month"),
  year_over_year_rent_growth: found("3.8%", "a year-over-year increase of 3.8%"),
  median_household_income: gap("The report does not state a median household income."),
};
