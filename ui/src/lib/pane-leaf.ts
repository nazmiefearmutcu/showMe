/**
 * The workspace leaf id of the pane that is rendering. Workspace provides it around each
 * native pane body, so a pane can act on its own leaf instead of whichever leaf has focus.
 * Null outside a workspace leaf (for example a pane rendered directly in a test).
 */
import { createContext } from "react";

export const PaneLeafContext = createContext<string | null>(null);
