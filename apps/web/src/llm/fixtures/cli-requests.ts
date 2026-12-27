const longText = (head: string) => `${head} ${"lorem ipsum ".repeat(40)}`;
const cached = { cache_control: { type: "ephemeral" } };

const schema = (properties: Record<string, unknown>, required: string[]) => ({
  $schema: "https://json-schema.org/draft/2020-12/schema",
  type: "object",
  properties,
  required,
  additionalProperties: false,
});

const TOOLS = ["Agent", "Bash", "Edit", "ListAgents", "Read", "ReportFindings", "ScheduleWakeup", "Skill", "ToolSearch", "Workflow", "DeferredToolPlaceholder", "Write"].map((name) => ({
  name,
  description: longText(name),
  input_schema: schema({ command: { description: "The command to execute", type: "string" }, timeout: { type: "number" }, background: { type: "boolean" }, paths: { type: "array", items: { type: "string" } } }, ["command"]),
  ...(name === "DeferredToolPlaceholder" ? { defer_loading: true } : {}),
}));

const SYSTEM = [
  { type: "text", text: "x-anthropic-billing-header: cc_version=2.1.355.aed; cc_entrypoint=sdk-ts;" },
  { type: "text", text: longText("You are a Claude agent"), ...cached },
  { type: "text", text: longText("You are an agent working with the user"), ...cached },
];

const METADATA = { user_id: JSON.stringify({ device_id: "0".repeat(64), account_uuid: "", session_id: "00000000-0000-4000-8000-000000000000", cc_entrypoint: "sdk-ts" }) };

const PNG = { type: "base64", data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", media_type: "image/png" };
const PDF = { type: "base64", media_type: "application/pdf", data: "JVBERi0xLjEKMSAwIG9iajw8L1R5cGUvQ2F0YWxvZy9QYWdlcyAyIDAgUj4+ZW5kb2JqCg==" };

const step = (n: number, name: string, input: Record<string, unknown>, result: unknown) => [
  { role: "assistant", content: [{ type: "text", text: `step ${n}` }, { type: "tool_use", id: `toolu_${n}`, name, input }] },
  { role: "user", content: [{ tool_use_id: `toolu_${n}`, type: "tool_result", ...(result as object) }] },
];

/**
 * The shapes of the requests claude-agent-acp 0.119.2 (Claude Code 2.1.355) sent, recorded against a fake upstream:
 * field sets, block types and nesting as recorded, long text shortened.
 */
export const CLI_MAIN_CALL = {
  model: "claude-opus-5-5",
  messages: [
    { role: "user", content: [{ type: "text", text: longText("<system-reminder>") }, { type: "text", text: "inspect the workspace step by step" }] },
    { role: "system", content: longText("# Environment"), output_config: { effort: "medium" } },
    { role: "assistant", content: [{ type: "text", text: "step 0" }, { type: "tool_use", id: "toolu_0", name: "ToolSearch", input: { query: "select:WebSearch", max_results: 5 } }] },
    { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_0", content: [{ type: "tool_reference", tool_name: "WebSearch" }] }, { type: "text", text: "Tool loaded." }] },
    ...step(1, "Bash", { command: "echo hi && ls /", description: "list root" }, { content: "hi\nbin\nboot", is_error: false }),
    ...step(2, "Write", { file_path: "/tmp/ws/a.txt", content: "hello\nworld\n" }, { content: "File created successfully at: /tmp/ws/a.txt" }),
    ...step(3, "Read", { file_path: "/tmp/ws/p.png" }, { content: [{ type: "image", source: PNG }] }),
    ...step(4, "Read", { file_path: "/tmp/ws/d.pdf" }, { content: [{ type: "text", text: "PDF file read: /tmp/ws/d.pdf (191 bytes)" }, { type: "document", source: PDF }] }),
    ...step(5, "Grep", { pattern: "hello", path: "/tmp/ws" }, { content: "<tool_use_error>Error: No such tool available: Grep</tool_use_error>", is_error: true, ...cached }),
  ],
  system: SYSTEM,
  tools: TOOLS,
  metadata: METADATA,
  max_tokens: 128_000,
  thinking: { type: "adaptive", display: "updates" },
  context_management: { edits: [{ type: "clear_thinking_20251015", keep: "all" }] },
  output_config: { effort: "medium" },
  stream: true,
};

export const CLI_TITLE_CALL = {
  model: "claude-opus-5-5",
  messages: [{ role: "user", content: [{ type: "text", text: longText("<session>\ninspect the workspace step by step\n</session>") }] }],
  system: SYSTEM,
  tools: [],
  metadata: METADATA,
  max_tokens: 64_000,
  output_config: { effort: "medium", format: { type: "json_schema", schema: schema({ title: { type: "string" } }, ["title"]) } },
  stream: false,
};

export const CLI_UNRECORDED_BLOCKS = {
  searchResult: { type: "search_result", source: "https://render.com/docs/sandbox", title: "Sandbox", content: [{ type: "text", text: "Render sandboxes" }], citations: { enabled: true } },
  toolAddition: { type: "tool_addition", tool: { type: "tool_reference", name: "WebSearch" } },
  toolRemoval: { type: "tool_removal", tool: { type: "tool_reference", name: "WebSearch" } },
};
