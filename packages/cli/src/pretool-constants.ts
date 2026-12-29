/**
 * Zero-dependency constants shared between the CLI fast path (`bin.ts`),
 * lightweight parser (`pretool-fast.ts`), and full policy engine (`pretool.ts`).
 */

export const READ_ONLY_TOOLS: ReadonlySet<string> = new Set([
  "Read",
  "Glob",
  "Grep",
  "LS",
  "ToolSearch",
  "WebSearch",
  "WebFetch",
  "TodoRead",
  "ListMcpResources",
  "ReadMcpResource",
  "ReadMcpResourceDir",
  "TaskList",
  "TaskGet",
  "TaskOutput",
  "CronList",
]);
