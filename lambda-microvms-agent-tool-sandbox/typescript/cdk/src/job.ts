export const TOOL_NAMES = ['http_get'] as const;
export const RESULT_SEQ = 'zz-result';

export type ToolName = typeof TOOL_NAMES[number];

export type Outcome = 'attempt' | 'ok' | 'error';

export interface ToolArgs {
  url: string;
}

export interface Credentials {
  accessKeyId: string;
  secretAccessKey: string;
  sessionToken: string;
}

export interface Step {
  action: string;
  target: string;
  outcome: Outcome;
  detail?: string;
}

export interface AuditEvent extends Step {
  runId: string;
  seq: string;
  at: number;
}

export interface Job {
  runId: string;
  tool: ToolName;
  args: ToolArgs;
  deadline: number;
  auditTable: string;
  region: string;
  credentials: Credentials;
}
