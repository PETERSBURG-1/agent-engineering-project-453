import http from 'node:http';
import { ingestEvents } from './ingest.js';
import { createWorkspace } from './workspace.js';
import { executeToolCall, getChangedFiles } from './toolops.js';
import { runStage } from './agent.js';
import { publishIssue } from './github.js';
import { runWorkflow } from './run.js';
import { incidentKeyForEvent } from './ingest.js';
import type { ModelInput, SdkEvent } from './types.js';

const PORT = Number(process.env.PORT || 8080);
const HOST = process.env.HOST || '0.0.0.0';

function sendJson(res: http.ServerResponse, status: number, body: unknown) {
  const text = JSON.stringify(body);
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
  res.end(text);
}

async function readBody(req: http.IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const b = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += b.length;
    if (size > 4 * 1024 * 1024) throw new Error('INPUT_LIMIT');
    chunks.push(b);
  }
  return Buffer.concat(chunks).toString('utf8');
}

function err(code: string, extra: Record<string, unknown> = {}) {
  return { error: code, ...extra };
}

async function handleCheck(body: any) {
  const operation = String(body?.operation || '');
  if (!operation) return err('UNKNOWN_OPERATION');

  if (operation === 'ingest') {
    const events = typeof body.events === 'string' ? body.events : '';
    const filters = body.filters && typeof body.filters === 'object' ? body.filters : undefined;
    return ingestEvents(events, filters as any);
  }

  if (operation === 'tools') {
    const repository = body.repository;
    const event = body.event as SdkEvent;
    const calls = Array.isArray(body.calls) ? body.calls : [];
    const config = body.config || {};
    const ws = await createWorkspace(repository, event);
    if ('error' in ws) return err(ws.error, { detail: (ws as any).detail });
    try {
      const results = [] as any[];
      for (const c of calls) {
        const name = String(c?.name || '');
        const args = (c?.arguments && typeof c.arguments === 'object') ? c.arguments : {};
        const r = await executeToolCall(ws.root, event, name, args, { mode: 'repair', outputBytes: config.outputBytes ?? 26000, baseSha: ws.baseSha });
        results.push(r);
      }
      const changedFiles = await getChangedFiles(ws.root, ws.baseSha);
      return { results, changedFiles, baseSha: ws.baseSha };
    } finally {
      await ws.cleanup();
    }
  }

  if (operation === 'investigate') {
    const repository = body.repository;
    const event = body.event as SdkEvent;
    const model = body.model as ModelInput;
    const config = body.config || {};
    const ws = await createWorkspace(repository, event);
    if ('error' in ws) return err(ws.error, { detail: (ws as any).detail });
    try {
      const incidentKey = incidentKeyForEvent(event);
      const result = await runStage({ stage: 'investigate', root: ws.root, event, incidentKey, model, config });
      return result;
    } finally {
      await ws.cleanup();
    }
  }

  if (operation === 'publish_issue') {
    const report = body.report;
    const evidence = Array.isArray(body.evidence) ? body.evidence : [];
    const incidentKey = String(body.incidentKey || report?.incidentKey || '');
    const github = body.github;
    try {
      return await publishIssue(report, evidence, incidentKey, github);
    } catch (e: any) {
      const msg = String(e?.message || e);
      if (msg.includes('GITHUB_TARGET_DENIED')) return err('GITHUB_TARGET_DENIED');
      return err(msg || 'PUBLISH_FAILED');
    }
  }

  if (operation === 'run') {
    const input = body.input;
    if (!input || typeof input !== 'object') return err('INVALID_INPUT: input required');
    try {
      return await runWorkflow(input);
    } catch (e: any) {
      const msg = String(e?.message || e);
      if (msg.includes('GITHUB_TARGET_DENIED')) return err('GITHUB_TARGET_DENIED');
      return err(msg.slice(0, 500) || 'RUN_FAILED');
    }
  }

  return err('UNKNOWN_OPERATION');
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
    if (req.method === 'GET' && url.pathname === '/health') {
      return sendJson(res, 200, { status: 'ok' });
    }
    if (req.method === 'POST' && url.pathname === '/check') {
      let raw = '';
      try {
        raw = await readBody(req);
      } catch (e: any) {
        return sendJson(res, 200, err(String(e?.message || e) === 'INPUT_LIMIT' ? 'INPUT_LIMIT' : 'INVALID_INPUT'));
      }
      let body: any;
      try {
        body = raw ? JSON.parse(raw) : {};
      } catch {
        return sendJson(res, 200, err('INVALID_JSON'));
      }
      const result = await handleCheck(body);
      return sendJson(res, 200, result);
    }
    return sendJson(res, 404, err('NOT_FOUND'));
  } catch (e: any) {
    return sendJson(res, 200, err(String(e?.message || 'INTERNAL_ERROR').slice(0, 500)));
  }
});

server.listen(PORT, HOST, () => {
  console.log(JSON.stringify({ listening: { host: HOST, port: PORT } }));
});
