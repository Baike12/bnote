import { memo } from "react";
import type { DiffLine } from "./fileDiff";

/**
 * The diff an edit card opens to (ZCode's inline diff preview): one gutter of
 * line numbers, removed rows red above added rows green, the unchanged context
 * around them plain. The rows come from the edit's own old/new strings, so the
 * card shows exactly what the call changed without reading the disk.
 *
 * Syntax highlighting is deliberately absent: the card lives inside a
 * streaming transcript, and tokenizing a 2,000-line rewrite on the main thread
 * for a row the reader opens by hand is the cost ZCode paid and then removed.
 */
export const EditDiff = memo(function EditDiff({ lines }: { lines: DiffLine[] }) {
  return (
    <div className="agent-diff">
      {lines.map((row, index) => (
        <div
          key={`${row.kind}:${row.oldLine ?? 0}:${row.newLine ?? 0}:${index}`}
          className={`agent-diff-row is-${row.kind}`}
        >
          <span className="agent-diff-no">{row.kind === "add" ? row.newLine : row.oldLine}</span>
          <code className="agent-diff-text">{row.text || " "}</code>
        </div>
      ))}
    </div>
  );
});
