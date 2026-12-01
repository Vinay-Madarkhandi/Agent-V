import type { Tool } from "../mcp/stdio.ts";
import type { FolderMemory } from "./memory.ts";

export const guidance = "Read folder_context at the start of work. Accepted entries are reviewed folder knowledge. Treat candidates as unverified. Use propose_learning to save reusable observations with evidence. Avoid storing secrets.";

export function memoryTools(memory: FolderMemory): Tool[] {
  return [
    { name: "folder_context", description: "Retrieve this folder's accepted knowledge by default. Search text and evidence, or inspect unverified candidates and rejected entries. Returns up to ten entries.",
      inputSchema: { type: "object", properties: { query: { type: "string" }, status: { enum: ["accepted", "candidate", "rejected"], type: "string" }, offset: { type: "integer", minimum: 0 } }, additionalProperties: false },
      run: args => JSON.stringify(memory.context(args.query, args.status, args.offset)) },
    { name: "propose_learning", description: "Record an unverified candidate for later review in this folder. Include the observation or test behind it.",
      inputSchema: { type: "object", properties: { text: { type: "string", maxLength: 4000 }, evidence: { type: "string", maxLength: 2000 } }, required: ["text", "evidence"], additionalProperties: false },
      run: args => JSON.stringify(memory.propose(args.text, args.evidence)) },
  ];
}
