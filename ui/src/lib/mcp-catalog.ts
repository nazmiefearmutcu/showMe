/**
 * Curated starting points for the MCP registry. Each entry is a public,
 * third-party server published by its maintainers; showMe never runs one
 * on its own. Picking an entry only pre-fills the Add form, which shows the
 * exact command and needs an explicit confirm before the server is saved.
 * Saving does not start it either: Start stays a separate, user-pressed action.
 */
import { EMPTY_DRAFT, type McpServerDraft, type McpTransport } from "./mcp";

export interface McpCatalogEntry {
  id: string;
  name: string;
  summary: string;
  transport: McpTransport;
  command: string;
  args: string[];
  /** Environment variable names the server reads. Values are entered by the user. */
  envKeys: string[];
  /** Plain-language install steps shown next to the command. */
  installNote: string;
  /** True when the server exposes tools that can change files or data. */
  canWrite: boolean;
  sourceUrl: string;
}

export const MCP_CATALOG: readonly McpCatalogEntry[] = [
  {
    id: "filesystem",
    name: "Filesystem",
    summary: "Read and write files inside the folders you allow.",
    transport: "stdio",
    command: "npx",
    args: ["-y", "@modelcontextprotocol/server-filesystem", "<folder you allow>"],
    envKeys: [],
    installNote:
      "Needs Node.js with npx. Replace the last argument with the one folder the server may access; it has no access outside it.",
    canWrite: true,
    sourceUrl: "https://github.com/modelcontextprotocol/servers",
  },
  {
    id: "memory",
    name: "Memory",
    summary: "A small knowledge graph kept in a local file.",
    transport: "stdio",
    command: "npx",
    args: ["-y", "@modelcontextprotocol/server-memory"],
    envKeys: ["MEMORY_FILE_PATH"],
    installNote:
      "Needs Node.js with npx. Optionally set MEMORY_FILE_PATH to choose where the graph is saved.",
    canWrite: true,
    sourceUrl: "https://github.com/modelcontextprotocol/servers",
  },
  {
    id: "fetch",
    name: "Fetch",
    summary: "Fetch a web page and return its readable text on request.",
    transport: "stdio",
    command: "uvx",
    args: ["mcp-server-fetch"],
    envKeys: [],
    installNote:
      "Needs uv (which provides uvx) and Python. It only reads pages; it does not write anything.",
    canWrite: false,
    sourceUrl: "https://github.com/modelcontextprotocol/servers",
  },
  {
    id: "git",
    name: "Git",
    summary: "Read a local Git repository: log, diff, status and branches.",
    transport: "stdio",
    command: "uvx",
    args: ["mcp-server-git", "--repository", "<path to the repository>"],
    envKeys: [],
    installNote:
      "Needs uv and Python. Replace the path with the repository to inspect. Some of its tools can change the repository.",
    canWrite: true,
    sourceUrl: "https://github.com/modelcontextprotocol/servers",
  },
];

export function catalogEntryById(id: string): McpCatalogEntry | null {
  return MCP_CATALOG.find((entry) => entry.id === id) ?? null;
}

/** The exact command line that will be saved, quoted only where a space needs it. */
export function catalogCommandPreview(entry: McpCatalogEntry): string {
  const parts = [entry.command, ...entry.args].map((part) =>
    /\s/.test(part) ? `"${part}"` : part,
  );
  return parts.join(" ");
}

/**
 * Pre-fills the Add form draft from a catalog entry. Environment values are never
 * prefilled: an empty NAME= line would be saved as a blank value, so the user adds it.
 */
export function catalogToDraft(entry: McpCatalogEntry): McpServerDraft {
  return {
    ...EMPTY_DRAFT,
    name: entry.name,
    transport: entry.transport,
    command: entry.command,
    argsText: entry.args.join("\n"),
  };
}
