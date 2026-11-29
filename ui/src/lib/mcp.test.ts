import { describe, expect, it } from "vitest";
import {
  EMPTY_DRAFT,
  buildToolArguments,
  draftToBody,
  filterTools,
  parseArgLines,
  parsePairLines,
  schemaFields,
  statusLabel,
  statusTone,
  validateServerDraft,
  type McpToolRow,
} from "./mcp";

const ENV_KEY = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;

describe("parseArgLines", () => {
  it("keeps spaces inside a line and drops blank lines", () => {
    expect(parseArgLines("-y\n\n  @scope/server --port 8080 \r\n")).toEqual([
      "-y",
      "@scope/server --port 8080",
    ]);
  });
});

describe("parsePairLines", () => {
  it("parses NAME=value lines and keeps equals signs inside values", () => {
    const { pairs, errors } = parsePairLines(
      "API_BASE=https://x.test/a?b=c\n",
      "=",
      ENV_KEY,
    );
    expect(pairs).toEqual({ API_BASE: "https://x.test/a?b=c" });
    expect(errors).toEqual([]);
  });

  it("reports a line without a separator and an invalid name instead of throwing", () => {
    const { pairs, errors } = parsePairLines("JUSTAWORD\n1BAD=x", "=", ENV_KEY);
    expect(pairs).toEqual({});
    expect(errors).toHaveLength(2);
    expect(errors[0]).toContain("NAME=value");
    expect(errors[1]).toContain("not a valid name");
  });
});

describe("validateServerDraft", () => {
  it("requires a command for a local server", () => {
    const errors = validateServerDraft({ ...EMPTY_DRAFT, name: "files" });
    expect(errors).toContain("A command is required for a local (stdio) server.");
  });

  it("requires a name", () => {
    expect(validateServerDraft({ ...EMPTY_DRAFT, command: "npx" })).toContain(
      "Name is required.",
    );
  });

  it("requires an http or https URL for a remote server", () => {
    const draft = {
      ...EMPTY_DRAFT,
      name: "remote",
      transport: "http" as const,
      url: "ftp://nope",
    };
    expect(validateServerDraft(draft)).toContain(
      "The URL must start with http:// or https://.",
    );
    expect(validateServerDraft({ ...draft, url: "https://mcp.example.test/mcp" })).toEqual(
      [],
    );
  });

  it("accepts a complete local draft", () => {
    expect(
      validateServerDraft({
        ...EMPTY_DRAFT,
        name: "files",
        command: "npx",
        argsText: "-y\nserver",
      }),
    ).toEqual([]);
  });

  it("flags bad environment names before any request is sent", () => {
    const errors = validateServerDraft({
      ...EMPTY_DRAFT,
      name: "x",
      command: "npx",
      envText: "9KEY=1",
    });
    expect(errors.some((e) => e.includes("not a valid name"))).toBe(true);
  });
});

describe("draftToBody", () => {
  it("sends command and args for stdio and clears the URL fields", () => {
    const body = draftToBody({
      ...EMPTY_DRAFT,
      name: " files ",
      command: " npx ",
      argsText: "-y\n@x/server",
      envText: "TOKEN_NAME=abc",
      url: "https://ignored.test",
      autoStart: true,
    });
    expect(body).toEqual({
      name: "files",
      transport: "stdio",
      command: "npx",
      args: ["-y", "@x/server"],
      env: { TOKEN_NAME: "abc" },
      url: "",
      headers: {},
      auto_start: true,
      enabled: true,
    });
  });

  it("sends URL and headers for http and clears the command fields", () => {
    const body = draftToBody({
      ...EMPTY_DRAFT,
      name: "remote",
      transport: "http",
      url: "https://mcp.example.test/mcp",
      headersText: "X-Api-Key: value",
      command: "ignored",
    });
    expect(body.url).toBe("https://mcp.example.test/mcp");
    expect(body.headers).toEqual({ "X-Api-Key": "value" });
    expect(body.command).toBe("");
    expect(body.args).toEqual([]);
  });
});

describe("schemaFields", () => {
  it("maps JSON schema types to form controls and marks required fields", () => {
    const fields = schemaFields({
      type: "object",
      required: ["path"],
      properties: {
        path: { type: "string", description: "File path" },
        mode: { type: "string", enum: ["r", "w"] },
        limit: { type: "integer" },
        ratio: { type: "number" },
        recursive: { type: "boolean", default: true },
        filter: { type: "object" },
        nullableName: { type: ["string", "null"] },
      },
    });
    const byName = Object.fromEntries(fields.map((f) => [f.name, f]));
    expect(byName.path).toMatchObject({
      kind: "string",
      required: true,
      description: "File path",
    });
    expect(byName.mode).toMatchObject({
      kind: "enum",
      options: ["r", "w"],
      required: false,
    });
    expect(byName.limit?.kind).toBe("integer");
    expect(byName.ratio?.kind).toBe("number");
    expect(byName.recursive).toMatchObject({ kind: "boolean", defaultValue: true });
    expect(byName.filter?.kind).toBe("json");
    expect(byName.nullableName?.kind).toBe("string");
  });

  it("returns no fields for a missing schema", () => {
    expect(schemaFields(null)).toEqual([]);
    expect(schemaFields({ type: "object" })).toEqual([]);
  });
});

describe("buildToolArguments", () => {
  const fields = schemaFields({
    type: "object",
    required: ["path", "limit"],
    properties: {
      path: { type: "string" },
      limit: { type: "integer" },
      mode: { type: "string" },
      filter: { type: "object" },
      recursive: { type: "boolean", default: true },
    },
  });

  it("names every missing required field", () => {
    const { args, errors } = buildToolArguments(fields, { path: "", limit: "" });
    expect(args).toEqual({});
    expect(errors).toEqual(["path is required.", "limit is required."]);
  });

  it("omits empty optional fields so the server defaults apply", () => {
    const { args, errors } = buildToolArguments(fields, {
      path: " /tmp/a ",
      limit: "10",
      mode: "",
      filter: "",
      recursive: true,
    });
    expect(errors).toEqual([]);
    expect(args).toEqual({ path: "/tmp/a", limit: 10 });
  });

  it("rejects a non-integer for an integer field", () => {
    const { errors } = buildToolArguments(fields, { path: "a", limit: "2.5" });
    expect(errors).toEqual(["limit must be a whole number."]);
  });

  it("parses JSON for object fields and reports invalid JSON", () => {
    expect(
      buildToolArguments(fields, { path: "a", limit: "1", filter: '{"x":1}' }).args.filter,
    ).toEqual({ x: 1 });
    expect(
      buildToolArguments(fields, { path: "a", limit: "1", filter: "{bad" }).errors,
    ).toEqual(["filter must be valid JSON."]);
  });

  it("sends a checkbox only when it differs from its default", () => {
    expect(
      buildToolArguments(fields, { path: "a", limit: "1", recursive: false }).args
        .recursive,
    ).toBe(false);
    expect(
      buildToolArguments(fields, { path: "a", limit: "1", recursive: true }).args,
    ).not.toHaveProperty("recursive");
  });
});

describe("filterTools", () => {
  const tools: McpToolRow[] = [
    {
      name: "read_file",
      description: "Read a file from disk",
      input_schema: {},
      write_like: false,
      enabled: true,
    },
    {
      name: "Delete_Item",
      description: "Remove an item",
      input_schema: {},
      write_like: true,
      enabled: false,
    },
  ];

  it("keeps everything for an empty query", () => {
    expect(filterTools(tools, "  ")).toHaveLength(2);
  });

  it("matches name or description, ignoring case", () => {
    expect(filterTools(tools, "DISK").map((t) => t.name)).toEqual(["read_file"]);
    expect(filterTools(tools, "delete_").map((t) => t.name)).toEqual(["Delete_Item"]);
    expect(filterTools(tools, "nothing")).toEqual([]);
  });
});

describe("status presentation", () => {
  it("maps running, starting and error to colour tokens and stopped stays neutral", () => {
    expect(statusTone("running")).toBe("positive");
    expect(statusTone("starting")).toBe("warn");
    expect(statusTone("error")).toBe("negative");
    expect(statusTone("stopped")).toBe("muted");
    expect(statusLabel("stopped")).toBe("Stopped");
  });
});

describe("buildToolArguments enum typing", () => {
  it("posts numeric and boolean enum choices with their schema type", () => {
    const fields = schemaFields({
      type: "object",
      required: ["level"],
      properties: {
        level: { type: "integer", enum: [1, 2, 3] },
        flag: { type: "boolean", enum: [true, false] },
      },
    });
    const { args, errors } = buildToolArguments(fields, { level: "2", flag: "true" });
    expect(errors).toEqual([]);
    expect(args.level).toBe(2);
    expect(args.flag).toBe(true);
  });

  it("names the allowed values when the enum text matches none", () => {
    const fields = schemaFields({
      type: "object",
      properties: { level: { type: "integer", enum: [1, 2, 3] } },
    });
    const { args, errors } = buildToolArguments(fields, { level: "9" });
    expect(args).toEqual({});
    expect(errors).toEqual(["level must be one of: 1, 2, 3."]);
  });
});
