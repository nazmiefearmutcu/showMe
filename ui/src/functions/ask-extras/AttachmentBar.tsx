/**
 * Attach local text, CSV or TSV files to the next ASK question.
 *
 * Each file is read in the browser (nothing is uploaded), then its sample is
 * scanned by the backend guard. Chips show what was attached and what the
 * guard removed. The query gets only the bounded summary; see ask-attach.ts.
 */
import { useId, useRef, useState } from "react";
import { guardText } from "@/lib/ai-extras-api";
import { attachmentLabel, readAttachment, type Attachment } from "@/lib/ask-attach";

export interface AttachedFile {
  id: string;
  attachment: Attachment;
  flags: string[];
}

export interface AttachmentBarProps {
  items: AttachedFile[];
  onChange: (next: AttachedFile[]) => void;
  disabled?: boolean;
}

let nextId = 0;

/** Line breaks inside a name are flattened so that one name is always one line. */
function oneLine(value: string): string {
  return value.replace(/\s*[\r\n]+\s*/g, " ").trim();
}

/**
 * Guards the sample, the file name and each column name, then returns the
 * cleaned attachment. Names are guarded as one block, one line each. If the
 * line count ever changes, the names are replaced by neutral labels (fail
 * closed) instead of keeping the unguarded originals.
 */
export async function guardAttachment(
  attachment: Attachment,
): Promise<{ attachment: Attachment; flags: string[] }> {
  const sample = await guardText(attachment.sample, "attachment");
  const flags = new Set(sample.flags);
  const lines = [attachment.name, ...attachment.columns].map(oneLine);
  let name = attachment.name;
  let columns = attachment.columns;
  const names = await guardText(lines.join("\n"), "attachment");
  names.flags.forEach((f) => flags.add(f));
  const cleaned = names.text.split("\n");
  if (cleaned.length === lines.length) {
    [name, ...columns] = cleaned as [string, ...string[]];
  } else {
    name = "attached file";
    columns = attachment.columns.map((_, i) => `column ${i + 1}`);
  }
  return {
    attachment: {
      ...attachment,
      name,
      sample: sample.text,
      columns,
      sampleTruncated: attachment.sampleTruncated || sample.truncated,
    },
    flags: [...flags],
  };
}

export function AttachmentBar({ items, onChange, disabled = false }: AttachmentBarProps) {
  const inputRef = useRef<HTMLInputElement>(null);
  const [errors, setErrors] = useState<string[]>([]);
  const [reading, setReading] = useState(false);
  const inputId = useId();

  const onPick = async (files: FileList | null) => {
    if (!files || files.length === 0) return;
    setReading(true);
    const nextErrors: string[] = [];
    const added: AttachedFile[] = [];
    for (const file of Array.from(files)) {
      const result = await readAttachment(file);
      if (!result.ok) {
        nextErrors.push(result.error);
        continue;
      }
      try {
        const guarded = await guardAttachment(result.attachment);
        added.push({
          id: `att-${++nextId}`,
          attachment: guarded.attachment,
          flags: guarded.flags,
        });
      } catch {
        nextErrors.push(
          `${file.name}: the safety check could not run, so it was not attached.`,
        );
      }
    }
    setErrors(nextErrors);
    setReading(false);
    if (added.length) onChange([...items, ...added]);
    if (inputRef.current) inputRef.current.value = "";
  };

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
      <div style={{ display: "flex", flexWrap: "wrap", gap: 6, alignItems: "center" }}>
        {/* A real button, so keyboard users can reach it; the file input itself is hidden. */}
        <button
          type="button"
          className="btn btn--ghost"
          disabled={disabled || reading}
          onClick={() => inputRef.current?.click()}
          aria-describedby={`${inputId}-hint`}
        >
          {reading ? "Reading…" : "Attach file"}
        </button>
        <span id={`${inputId}-hint`} className="u-sr-only">
          Attach .txt, .md, .log, .json, .csv or .tsv files up to 512 KB
        </span>
        <input
          id={inputId}
          ref={inputRef}
          type="file"
          multiple
          accept=".txt,.md,.log,.json,.csv,.tsv"
          disabled={disabled || reading}
          onChange={(e) => void onPick(e.target.files)}
          style={{ display: "none" }}
          data-testid="ask-attach-input"
        />
        {items.map((item) => (
          <span
            key={item.id}
            data-testid="ask-attachment-chip"
            style={{
              display: "inline-flex",
              alignItems: "center",
              gap: 6,
              padding: "2px 8px",
              fontSize: 11,
              border: "1px solid var(--border-subtle)",
              borderRadius: 4,
              color: "var(--text-primary)",
            }}
          >
            {attachmentLabel(item.attachment)}
            {item.flags.length > 0 ? (
              <span
                style={{ color: "var(--warn)" }}
                title={`Removed instruction-like text: ${item.flags.join(", ")}`}
              >
                guard removed text
              </span>
            ) : null}
            <button
              type="button"
              className="btn btn--ghost"
              aria-label={`Remove ${item.attachment.name}`}
              disabled={disabled}
              onClick={() => onChange(items.filter((x) => x.id !== item.id))}
            >
              Remove
            </button>
          </span>
        ))}
      </div>
      {errors.map((message) => (
        <p
          key={message}
          role="alert"
          style={{ margin: 0, fontSize: 11, color: "var(--negative)" }}
        >
          {message}
        </p>
      ))}
    </div>
  );
}
