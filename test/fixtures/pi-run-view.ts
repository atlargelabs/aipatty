/** Synthetic Pi records. Do not substitute logs from a real run. */
export const viewRun = "20260102T010101-aaaaaaaa";
export const viewJob = "2beaba3f-8d18-4d6e-a404-bedd84f6a16b";
export const viewChild = "child-1767319200000.log";

export const startTool = (toolCallId: string, toolName: string, args: unknown) => ({
  type: "tool_execution_start", toolCallId, toolName, args,
});
export const endTool = (toolCallId: string, toolName: string, result: unknown, isError = false) => ({
  type: "tool_execution_end", toolCallId, toolName, result, isError,
});
// Match pi-agent-core's serialized field order in JSON print mode, with status after content.
export const toolResultEvent = (toolCallId: string, toolName: string, text: string, isError = false) => ({
  type: "message_end", message: { role: "toolResult", toolCallId, toolName, content: [{ type: "text", text }], details: {}, isError, timestamp: 0 },
});
export const proseEvent = (text: string) => ({
  type: "message_end", message: { role: "assistant", content: [{ type: "text", text }] },
});
export const jsonLine = (event: unknown) => JSON.stringify(event) + "\n";
export const jsonLines = (...events: unknown[]) => events.map(jsonLine).join("");
