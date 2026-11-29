import { useState } from "react";
import {
  buildSheetRows,
  queueSheetImport,
  SheetBridgeError,
  type SheetTableInput,
} from "./bridge";
import "./ui/SheetPane.css";

/**
 * "Send to SHEET" for any table a pane shows. Builds the stamped sheet rows and queues them
 * for the SHEET pane. Panes place this in their header actions; the send is never automatic.
 */
export function SendToSheetButton(props: SheetTableInput) {
  const [status, setStatus] = useState<string | null>(null);

  const send = () => {
    try {
      queueSheetImport(buildSheetRows(props));
      setStatus("Sent to SHEET");
    } catch (err) {
      setStatus(
        err instanceof SheetBridgeError ? err.message : "Could not send the table.",
      );
    }
  };

  return (
    <span className="sheet-send">
      <button
        type="button"
        className="sheet-btn"
        onClick={send}
        aria-label={`Send ${props.sourceCode} table to SHEET`}
      >
        Send to SHEET
      </button>
      {status ? (
        <span role="status" className="sheet-muted">
          {status}
        </span>
      ) : null}
    </span>
  );
}
