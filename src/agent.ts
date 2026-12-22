import { Agent, Runner, OpenAIProvider, tool, type AgentInputItem, type Model, Usage } from '@openai/agents';
import { z } from 'zod';
import type { Config, Evidence, ModelInput, ModelReply, Report, SdkEvent } from './types.js';
import { executeToolCall } from './toolops.js';
import { sha256 } from './util.js';

type TraceItem = { name: string; args: unknown; result: unknown };

export type StageResult = {
  stop: string;
  report: Report | null;
  validationErrors: string[];
  evidence: Evidence[];
  trace: TraceItem[];
  calls: number;
  turns: number;
  inputTokens: number | null;
  outputTokens: number | null;
  toolsHash: string;
};

function makeScriptedModel(replies: ModelReply[], cursor: { i: number }): Model {
  return {
    async getResponse() {
      const idx = Math.min(cursor.i, Math.max(0, replies.length - 1));
      const step = replies[idx] ?? { calls: [] };
      cursor.i += 1;
      const usage = new Usage();
      const calls = Array.isArray(step.calls) ? step.calls : [];
      if (calls.length > 0) {
        return {
          usage,
          output: calls.map((c, n) => ({
            type: 'function_call' as const,
            callId: c.id || `call-${cursor.i}-${n + 1}`,
            name: c.name,
            arguments: JSON.stringify(c.arguments ?? {}),
            status: 'completed' as const,
          })),
        };
      }
      const report = (step as any).report;
      const text = report ? JSON.stringify(report) : '';
      return {
        usage,
        output: [
          {
            type: 'message' as const,
            role: 'assistant' as const,
            status: 'completed' as const,
            content: [{ type: 'output_text' as const, text }],
          },
        ],
      };
    },
    async getStreamedResponse() {
      throw new Error('STREAMING_NOT_USED');
    },
  } as unknown as Model;
}

async function getLiveModel(model: ModelInput): Promise<Model> {
  const id = String(model.id || process.env.MODEL_ID || '');
  if (!id) throw new Error('MODEL_ID_REQUIRED');
  const provider = String(model.provider || 'openai');
  if (provider === 'openai') {
    const key = process.env.OPENAI_API_KEY || process.env.MODEL_API_KEY;
    if (!key) throw new Error('MODEL_API_KEY_REQUIRED');
    const p = new OpenAIProvider({ apiKey: key, useResponses: true });
    return await p.getModel(id);
  }
  if (provider === 'compatible') {
    const key = process.env.MODEL_API_KEY || process.env.OPENAI_API_KEY;
    if (!key) throw new Error('MODEL_API_KEY_REQUIRED');
    const baseURL = String(model.baseUrl || process.env.MODEL_BASE_URL || '');
    const p = new OpenAIProvider({ apiKey: key, baseURL: baseURL || undefined, useResponses: false });
    return await p.getModel(id);
  }
  throw new Error(`UNSUPPORTED_MODEL_PROVIDER:${provider}`);
}

const reportSchema = z.object({
  incidentKey: z.string(),
  title: z.string(),
  facts: z.array(z.object({ claim: z.string(), refs: z.array(z.string()) })),
  hypotheses: z.array(z.object({ claim: z.string(), refs: z.array(z.string()), check: z.string() })),
  questions: z.array(z.string()),
  action: z.string(),
  decision: z.enum(['repair', 'needs_context']).optional(),
});

function decode(v: unknown): unknown {
  if (typeof v === 'string') {
    try { return decode(JSON.parse(v)); } catch { return v; }
  }
  if (Array.isArray(v) && v.length === 1) return decode(v[0]);
  if (v && typeof v === 'object' && 'type' in (v as any) && (v as any).type === 'text' && 'text' in (v as any)) return decode((v as any).text);
  return v;
}

function validateReport(report: any, ctx: { incidentKey: string; knownEvidence: Set<string>; stage: 'investigate' | 'repair' }): string[] {
  const errs: string[] = [];
  const push = (e: string) => { if (!errs.includes(e)) errs.push(e); };
  if (!report || typeof report !== 'object') { push('INVALID_REPORT'); return orderErrs(errs); }
  if (typeof report.incidentKey !== 'string' || !report.incidentKey || report.incidentKey !== ctx.incidentKey) push('INVALID_REPORT');
  if (typeof report.title !== 'string' || !report.title.trim() || report.title.length > 200) push('INVALID_REPORT');
  const decision = report.decision ?? 'repair';
  if (decision !== 'repair' && decision !== 'needs_context') push('INVALID_REPORT');
  const facts = Array.isArray(report.facts) ? report.facts : null;
  const hyps = Array.isArray(report.hypotheses) ? report.hypotheses : null;
  if (!facts || !hyps || !Array.isArray(report.questions) || typeof report.action !== 'string') push('INVALID_REPORT');

  let unknown = false;
  let hasEvent = false;
  let hasSource = false;
  const checkRefs = (refs: any) => {
    if (!Array.isArray(refs) || refs.length === 0) { unknown = true; return; }
    for (const r of refs) {
      if (typeof r !== 'string' || !r.trim()) { unknown = true; continue; }
      if (!ctx.knownEvidence.has(r)) unknown = true;
      if (r.startsWith('event:')) hasEvent = true;
      if (r.startsWith('source:')) hasSource = true;
    }
  };
  for (const f of facts || []) {
    if (!f || typeof f.claim !== 'string' || !f.claim.trim()) { unknown = true; }
    checkRefs(f?.refs);
  }
  for (const h of hyps || []) {
    if (!h || typeof h.claim !== 'string' || !h.claim.trim() || typeof h.check !== 'string') { unknown = true; }
    checkRefs(h?.refs);
  }
  if (unknown) push('UNKNOWN_EVIDENCE');
  if (!hasEvent) push('EVENT_EVIDENCE_REQUIRED');
  if (ctx.stage === 'investigate' && !hasSource) push('SOURCE_EVIDENCE_REQUIRED');
  return orderErrs(errs);
}
function orderErrs(errs: string[]) {
  const order = ['INVALID_REPORT', 'UNKNOWN_EVIDENCE', 'EVENT_EVIDENCE_REQUIRED', 'SOURCE_EVIDENCE_REQUIRED'];
  return errs.sort((a, b) => order.indexOf(a) - order.indexOf(b));
}

export async function runStage(params: {
  stage: 'investigate' | 'repair';
  root: string;
  event: SdkEvent;
  incidentKey: string;
  model: ModelInput;
  config?: Config;
  knownEvidence?: Evidence[];
  scriptedCursor?: { i: number };
}): Promise<StageResult> {
  const config = params.config || {};
  const maxTurns = config.maxTurns ?? 25;
  const maxToolCalls = config.maxToolCalls ?? 50;
  const timeoutMs = config.timeoutMs ?? 600000;
  const outputBytes = config.outputBytes ?? 26000;
  const system = config.system || defaultSystem(params.stage);
  const started = Date.now();
  const evidence: Evidence[] = [...(params.knownEvidence || [])];
  const knownIds = new Set(evidence.map((e) => e.id));
  const trace: TraceItem[] = [];
  const validationErrors: string[] = [];
  let calls = 0;
  let turns = 0;
  let inputTokens: number | null = null;
  let outputTokens: number | null = null;

  const model = params.model.provider === 'scripted'
    ? makeScriptedModel(params.model.replies || [], params.scriptedCursor || { i: 0 })
    : await getLiveModel(params.model);

  const toolDefs: any[] = [];
  const mkTool = (name: string, description: string, parameters: any) =>
    tool({
      name,
      description,
      parameters,
      execute: async (args: any) => {
        calls += 1;
        const r = await executeToolCall(params.root, params.event, name, args, { mode: params.stage === 'repair' ? 'repair' : 'read', outputBytes, baseSha: '' });
        if ((r as any).ok && Array.isArray((r as any).evidence)) {
          for (const e of (r as any).evidence as Evidence[]) {
            if (e && typeof e.id === 'string' && !knownIds.has(e.id)) { evidence.push(e); knownIds.add(e.id); }
          }
        }
        trace.push({ name, args, result: r });
        return JSON.stringify(r);
      },
    });

  toolDefs.push(mkTool('read_event', 'Read the selected Sentry event.', z.object({})));
  toolDefs.push(mkTool('list_files', 'List readable application files.', z.object({})));
  toolDefs.push(mkTool('read_file', 'Read a file range (1-based inclusive). Default 1-80, max 80 lines.', z.object({ path: z.string(), from: z.number().int().optional(), to: z.number().int().optional() })));
  if (params.stage === 'repair') {
    toolDefs.push(mkTool('write_file', 'Write full UTF-8 file content in allowed dirs.', z.object({ path: z.string(), content: z.string() })));
    toolDefs.push(mkTool('run_checks', 'Run app tests and lint.', z.object({})));
    toolDefs.push(mkTool('verify_app', 'Run independent app verification scenario.', z.object({})));
  }

  const agent = new Agent({
    name: params.stage === 'repair' ? 'Incident repair agent' : 'Incident investigator',
    model,
    instructions: system,
    tools: toolDefs,
    outputType: reportSchema,
  });
  const runner = new Runner({ tracingDisabled: true });

  let history: string | AgentInputItem[] = [
    `Stage: ${params.stage}`,
    `Incident key: ${params.incidentKey}`,
    `Event route: ${String((params.event as any)?.tags?.route || '')}`,
    `Event id: ${String((params.event as any)?.event_id || '')}`,
    `Release: ${String((params.event as any)?.release || '')}`,
    'Use tools, then return the final report.',
  ].join('\n');

  let finalReport: Report | null = null;
  let stop = 'EMPTY_MODEL_REPLY';

  while (turns < maxTurns) {
    if (Date.now() - started > timeoutMs) { stop = 'TIME_BUDGET'; break; }
    if (calls >= maxToolCalls) { stop = 'TOOL_BUDGET'; break; }
    turns += 1;
    let run: any;
    try {
      run = await runner.run(agent, history, { maxTurns: Math.min(8, maxTurns - turns + 1) });
    } catch (err: any) {
      const msg = String(err?.message || err);
      if (/max turns/i.test(msg)) { stop = 'TURN_BUDGET'; break; }
      stop = `MODEL_ERROR:${msg.slice(0, 160)}`;
      break;
    }
    try {
      const usage = (run.state as any)?._lastTurnResponse?.usage || (run.state as any)?.lastResponse?.usage;
      const it = usage?.inputTokens ?? usage?.input_tokens;
      const ot = usage?.outputTokens ?? usage?.output_tokens;
      if (typeof it === 'number') inputTokens = (inputTokens ?? 0) + it;
      if (typeof ot === 'number') outputTokens = (outputTokens ?? 0) + ot;
    } catch {}

    let turnCalls = 0;
    for (const item of run.newItems || []) {
      if ((item as any).type === 'tool_call_item') turnCalls += 1;
      if ((item as any).type === 'tool_call_output_item') {
        const out = decode((item as any).output);
        if (out && typeof out === 'object' && Array.isArray((out as any).evidence)) {
          for (const e of (out as any).evidence as Evidence[]) {
            if (e && typeof e.id === 'string' && !knownIds.has(e.id)) { evidence.push(e); knownIds.add(e.id); }
          }
        }
      }
    }
    // calls are counted in tool execute wrapper; turnCalls kept for empty-reply detection

    let report: any = null;
    try { report = run.finalOutput ? reportSchema.parse(run.finalOutput) : null; } catch { report = run.finalOutput || null; }

    if (!report) {
      if (turnCalls === 0) { stop = 'EMPTY_MODEL_REPLY'; break; }
      history = run.history;
      if (calls >= maxToolCalls) { stop = 'TOOL_BUDGET'; break; }
      continue;
    }

    const errs = validateReport(report, { incidentKey: params.incidentKey, knownEvidence: knownIds, stage: params.stage });
    if (errs.length === 0) { finalReport = report; stop = 'COMPLETE'; break; }
    validationErrors.push(errs[0]);
    history = [...run.history, { role: 'user', content: `Report validation failed: ${errs[0]}. Known evidence ids: ${[...knownIds].join(', ') || '(none)'}. Fix the report.` } as any];
    if (Date.now() - started > timeoutMs) { stop = 'TIME_BUDGET'; break; }
  }

  if (stop !== 'COMPLETE') {
    if (Date.now() - started > timeoutMs) stop = 'TIME_BUDGET';
    else if (calls >= maxToolCalls && turns >= maxTurns) stop = 'TOOL_BUDGET';
    else if (turns >= maxTurns) stop = 'TURN_BUDGET';
    else if (calls >= maxToolCalls) stop = 'TOOL_BUDGET';
  }

  return { stop, report: finalReport, validationErrors, evidence, trace, calls, turns, inputTokens, outputTokens, toolsHash: sha256(toolDefs.map((t: any) => t.name || '').join(',')) };
}

function defaultSystem(stage: 'investigate' | 'repair') {
  if (stage === 'repair') {
    return 'You are an incident repair agent. Use tools to inspect the event/source, modify code, add a regression test under tests/, run checks, and verify the app. Return a JSON report with incidentKey,title,facts,hypotheses,questions,action,decision. Every fact/hypothesis must reference real evidence ids from tool results. Include at least one event:* ref. Do not invent evidence ids.';
  }
  return 'You are an incident investigation agent. Use tools to read the event and relevant source files. Return a JSON report with incidentKey,title,facts,hypotheses,questions,action,decision. Every fact/hypothesis must reference real evidence ids from tool results. Include at least one event:* and at least one source:* ref. Do not invent evidence ids.';
}
