// Splits a version's text into segments by evidence ranges (which can overlap —
// two values may quote the same sentence), so each piece knows which values cite it.
export interface EvidenceRange {
  valueId: string;
  start: number;
  end: number;
}

export interface Segment {
  text: string;
  start: number;
  valueIds: string[];
}

export function segmentText(text: string, ranges: EvidenceRange[]): Segment[] {
  const valid = ranges.filter((r) => r.start >= 0 && r.end <= text.length && r.end > r.start);
  const cuts = [...new Set([0, text.length, ...valid.flatMap((r) => [r.start, r.end])])].sort((a, b) => a - b);
  const segments: Segment[] = [];
  for (let i = 0; i < cuts.length - 1; i++) {
    const start = cuts[i] ?? 0;
    const end = cuts[i + 1] ?? text.length;
    if (end <= start) continue;
    segments.push({ text: text.slice(start, end), start, valueIds: valid.filter((r) => r.start <= start && r.end >= end).map((r) => r.valueId) });
  }
  return segments;
}
