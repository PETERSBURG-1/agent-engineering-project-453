export type Json = null | boolean | number | string | Json[] | { [k: string]: Json };

export type SdkEvent = {
  event_id: string;
  timestamp?: number | string;
  release?: string;
  environment?: string;
  tags?: { route?: string; run_id?: string; request_id?: string; [k: string]: unknown };
  exception?: { values?: Array<{ type?: string; value?: string; stacktrace?: { frames?: Frame[] } }> };
  breadcrumbs?: unknown[];
  [k: string]: unknown;
};

export type Frame = {
  filename?: string;
  function?: string;
  lineno?: number;
  in_app?: boolean;
  [k: string]: unknown;
};

export type Evidence = { id: string; kind: string; value: unknown };

export type ToolCall = { id?: string; name: string; arguments?: Record<string, unknown> };

export type ToolResult =
  | { ok: true; data: unknown; evidence?: Evidence[]; truncated?: boolean }
  | { ok: false; error: string; truncated?: boolean; data?: unknown };

export type Report = {
  incidentKey: string;
  title: string;
  facts: Array<{ claim: string; refs: string[] }>;
  hypotheses: Array<{ claim: string; refs: string[]; check: string }>;
  questions: string[];
  action: string;
  decision?: 'repair' | 'needs_context';
};

export type Config = {
  maxTurns?: number;
  maxToolCalls?: number;
  maxModelCalls?: number;
  timeoutMs?: number;
  outputBytes?: number;
  system?: string;
};

export type ModelInput = {
  provider: 'scripted' | 'openai' | 'compatible' | string;
  id?: string;
  baseUrl?: string;
  replies?: ModelReply[];
  [k: string]: unknown;
};

export type ModelReply = {
  calls?: Array<{ id?: string; name: string; arguments?: Record<string, unknown> }>;
  report?: Report;
  inputTokens?: number | null;
  outputTokens?: number | null;
};

export type RepositoryInput =
  | { url: string; ref?: string; files?: never }
  | { files: Record<string, string>; url?: string; ref?: string };

export type CheckRequest = { operation: string; [k: string]: unknown };

export type Incident = {
  key: string;
  route: string;
  type: string;
  message: string;
  events: SdkEvent[];
};
