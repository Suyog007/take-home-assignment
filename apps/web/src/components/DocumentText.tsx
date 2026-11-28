// The version's stored text with every quote highlighted; the selected value's
// quote is emphasized and scrolled into view. Positions come from the API and
// are positions in this exact text (line breaks included).
import { useEffect, useMemo, useRef } from "react";
import { segmentText, type EvidenceRange } from "../highlight.js";

export function DocumentText(props: { text: string; ranges: EvidenceRange[]; selectedId: string | null; onSelect: (valueId: string) => void }) {
  const segments = useMemo(() => segmentText(props.text, props.ranges), [props.text, props.ranges]);
  const selectedRef = useRef<HTMLElement | null>(null);

  useEffect(() => {
    selectedRef.current?.scrollIntoView?.({ block: "center", behavior: "smooth" });
  }, [props.selectedId]);

  const isSelected = (ids: string[]) => props.selectedId !== null && ids.includes(props.selectedId);
  const firstSelected = segments.findIndex((s) => isSelected(s.valueIds));

  return (
    <pre className="document-text" aria-label="Document text">
      {segments.map((s, i) => {
        if (s.valueIds.length === 0) return <span key={s.start}>{s.text}</span>;
        const selected = isSelected(s.valueIds);
        return (
          <mark
            key={s.start}
            ref={i === firstSelected ? selectedRef : undefined}
            className={selected ? "quote quote-selected" : "quote"}
            data-value-ids={s.valueIds.join(" ")}
            onClick={() => props.onSelect(selected && props.selectedId ? props.selectedId : (s.valueIds[0] ?? ""))}
          >
            {s.text}
          </mark>
        );
      })}
    </pre>
  );
}
