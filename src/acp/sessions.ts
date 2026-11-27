// Durable ACP conversation ↔ Supervisor task binding. One file per conversation under $SUPERVISOR_HOME/acp/sessions.
// The Supervisor journal stays authoritative for the task; this only records which task a conversation is about
// and how far its progress has been shown, so reopening or restarting never creates a second task.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { supervisorHome } from "../config.ts";
import { atomicWrite } from "../util/fs.ts";

export interface AcpSession {
  sessionId: string;
  cwd: string;
  createdAt: string;
  /** False for sessions outside the control workspace (e.g. a client's hidden title-generation sessions): they never act. */
  controlled: boolean;
  taskId?: string;
  /** Last journal sequence shown in this conversation. */
  shownSeq: number;
}

const SESSION_ID = /^acp-[a-z0-9]{16,40}$/;
const dir = () => join(supervisorHome(), "acp", "sessions");
const file = (id: string) => join(dir(), `${id}.json`);

export const newSessionId = (): string => `acp-${randomBytes(12).toString("hex")}`;

export function loadSession(id: string): AcpSession | undefined {
  if (!SESSION_ID.test(id) || !existsSync(file(id))) return undefined;
  try { return JSON.parse(readFileSync(file(id), "utf8")) as AcpSession; } catch { return undefined; }
}

export function saveSession(s: AcpSession): void {
  if (!SESSION_ID.test(s.sessionId)) throw new Error("invalid session id");
  atomicWrite(file(s.sessionId), JSON.stringify(s, null, 2));
}
