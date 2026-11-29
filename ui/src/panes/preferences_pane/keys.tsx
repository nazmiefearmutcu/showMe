/**
 * Keys: the keyboard shortcuts, with a capture button per action. Pressing a
 * key combination saves it at once when it is free; a combination that is
 * already used, or that is a standard editing shortcut, is refused with the
 * reason shown. Escape cancels a capture.
 */
import { useState, type KeyboardEvent as ReactKeyboardEvent } from "react";
import { Card, CardBody, CardHeader } from "@/design-system";
import {
  KEY_ACTIONS,
  bindingFromEvent,
  effectiveBindings,
  formatBinding,
  useKeymap,
  type KeyAction,
} from "@/lib/keybindings";

interface Notice {
  tone: "ok" | "fail";
  text: string;
}

export function KeysSection() {
  const overrides = useKeymap((s) => s.overrides);
  const setBinding = useKeymap((s) => s.setBinding);
  const resetBinding = useKeymap((s) => s.resetBinding);
  const resetAll = useKeymap((s) => s.resetAll);
  const bindings = effectiveBindings(overrides);
  const [capturing, setCapturing] = useState<string | null>(null);
  const [notice, setNotice] = useState<Notice | null>(null);

  const finishCapture = (action: KeyAction, e: ReactKeyboardEvent<HTMLButtonElement>) => {
    e.preventDefault();
    e.stopPropagation();
    if (e.key === "Escape" && !e.metaKey && !e.ctrlKey && !e.altKey && !e.shiftKey) {
      setCapturing(null);
      setNotice(null);
      return;
    }
    const binding = bindingFromEvent(e.nativeEvent);
    if (!binding) {
      setNotice({ tone: "fail", text: "Press a key together with Ctrl or Command." });
      return;
    }
    const result = setBinding(action.id, binding);
    if (result.ok) {
      setNotice({ tone: "ok", text: `${action.label}: ${formatBinding(binding, true)}` });
      setCapturing(null);
    } else {
      setNotice({
        tone: "fail",
        text: result.reason ?? "This combination cannot be used.",
      });
    }
  };

  return (
    <Card>
      <CardHeader>Keyboard shortcuts</CardHeader>
      <CardBody>
        <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
          <div className="u-text-mute" style={{ fontSize: "var(--font-size-sm)" }}>
            Shortcuts take effect at once. Text fields keep their own keys.
          </div>
          <table style={{ width: "100%", borderCollapse: "collapse" }}>
            <thead>
              <tr className="u-text-mute" style={{ textAlign: "left" }}>
                <th scope="col" style={{ padding: "4px 0", fontWeight: 500 }}>
                  Action
                </th>
                <th scope="col" style={{ padding: "4px 0", fontWeight: 500 }}>
                  Keys
                </th>
                <th scope="col" style={{ padding: "4px 0", fontWeight: 500 }}>
                  <span className="u-text-mute">Change</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {KEY_ACTIONS.map((action) => {
                const current = bindings[action.id];
                const changed = overrides[action.id] !== undefined;
                const isCapturing = capturing === action.id;
                return (
                  <tr key={action.id} data-testid={`key-row-${action.id}`}>
                    <td style={{ padding: "6px 0" }}>{action.label}</td>
                    <td
                      style={{
                        padding: "6px 0",
                        fontVariantNumeric: "tabular-nums",
                        fontFamily: "var(--font-mono, monospace)",
                      }}
                    >
                      {formatBinding(current, true)}
                      {changed && <span className="u-text-mute"> (changed)</span>}
                    </td>
                    <td style={{ padding: "6px 0", display: "flex", gap: 6 }}>
                      <button
                        type="button"
                        aria-label={`Change shortcut for ${action.label}`}
                        onClick={() => {
                          setNotice(null);
                          setCapturing(isCapturing ? null : action.id);
                        }}
                        onKeyDown={
                          isCapturing ? (e) => finishCapture(action, e) : undefined
                        }
                        onBlur={() => {
                          if (isCapturing) setCapturing(null);
                        }}
                        aria-pressed={isCapturing}
                      >
                        {isCapturing ? "Press keys (Esc to cancel)" : "Change"}
                      </button>
                      {changed && (
                        <button
                          type="button"
                          aria-label={`Reset shortcut for ${action.label}`}
                          onClick={() => {
                            resetBinding(action.id);
                            setNotice({
                              tone: "ok",
                              text: `${action.label} is back to ${formatBinding(action.defaultBinding, true)}.`,
                            });
                          }}
                        >
                          Reset
                        </button>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
          <div style={{ display: "flex", gap: 8, alignItems: "center" }}>
            <button
              type="button"
              onClick={() => {
                resetAll();
                setNotice({
                  tone: "ok",
                  text: "All shortcuts are back to their defaults.",
                });
              }}
              disabled={Object.keys(overrides).length === 0}
            >
              Reset all to defaults
            </button>
            {notice && (
              <span
                role={notice.tone === "fail" ? "alert" : "status"}
                style={{
                  color: notice.tone === "fail" ? "var(--negative)" : "var(--positive)",
                }}
              >
                {notice.text}
              </span>
            )}
          </div>
        </div>
      </CardBody>
    </Card>
  );
}
