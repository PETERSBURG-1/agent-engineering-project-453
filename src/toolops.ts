import fs from 'node:fs/promises';
import path from 'node:path';
import { spawn } from 'node:child_process';
import net from 'node:net';
import { randomUUID } from 'node:crypto';
import type { Evidence, SdkEvent, ToolResult } from './types.js';
import { ensureDir, exists, shortHash, byteLen } from './util.js';

const READ_ALLOW_ROOT_FILES = new Set(['README.md', 'Makefile', 'package.json', 'tsconfig.json']);
const READ_ALLOW_DIRS = ['src', 'public', 'tests'];
const WRITE_ALLOW_DIRS = ['src', 'public', 'tests'];
const WRITE_DENY = new Set(['src/telemetry.ts']);

function normRel(p: string): string {
  return p.replace(/\\/g, '/').replace(/^\/+/, '').replace(/^\.\//, '');
}
function denyPath(p: string): string | null {
  if (typeof p !== 'string' || !p || p.includes('\0')) return 'PATH_DENIED';
  const n = normRel(p);
  if (!n || n.startsWith('..') || n.split('/').includes('..') || path.isAbsolute(p)) return 'PATH_DENIED';
  if (n.split('/').includes('.git') || n.split('/').includes('node_modules') || n.split('/').some((s) => s === '.env' || s.startsWith('.env'))) return 'PATH_DENIED';
  if (/[:*?"<>|]/.test(p)) return 'PATH_DENIED';
  return null;
}
function canRead(n: string): boolean {
  if (READ_ALLOW_ROOT_FILES.has(n)) return true;
  return READ_ALLOW_DIRS.some((d) => n === d || n.startsWith(d + '/'));
}
function canWrite(n: string): boolean {
  if (WRITE_DENY.has(n)) return false;
  return WRITE_ALLOW_DIRS.some((d) => n === d || n.startsWith(d + '/'));
}
function inside(root: string, target: string) {
  const rel = path.relative(root, target);
  return rel === '' || (!rel.startsWith('..' + path.sep) && rel !== '..' && !path.isAbsolute(rel));
}

function quoteArg(arg: string): string {
  if (!/[ \t"'`$&|<>()^%!]/.test(arg)) return arg;
  return `"${arg.replace(/"/g, '\\"')}"`;
}

async function runCmd(cmd: string, args: string[], opts: { cwd: string; env?: Record<string, string | undefined>; timeoutMs?: number }) {
  return await new Promise<{ code: number | null; stdout: string; stderr: string; timedOut: boolean }>((resolve) => {
    const useShell = process.platform === 'win32';
    const child = spawn(cmd, useShell ? args.map(quoteArg) : args, { cwd: opts.cwd, env: opts.env, stdio: ['pipe', 'pipe', 'pipe'], shell: useShell });
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    const timer = opts.timeoutMs
      ? setTimeout(() => {
          timedOut = true;
          try {
            child.kill('SIGKILL');
          } catch {}
        }, opts.timeoutMs)
      : null;
    child.stdout.on('data', (d) => {
      stdout += String(d);
      if (stdout.length > 40000) stdout = stdout.slice(-40000);
    });
    child.stderr.on('data', (d) => {
      stderr += String(d);
      if (stderr.length > 40000) stderr = stderr.slice(-40000);
    });
    child.on('error', (err) => {
      if (timer) clearTimeout(timer);
      resolve({ code: null, stdout, stderr: stderr + '\n' + String(err), timedOut });
    });
    child.on('close', (code) => {
      if (timer) clearTimeout(timer);
      resolve({ code, stdout, stderr, timedOut });
    });
  });
}

function cleanEnv(extra: Record<string, string | undefined> = {}): Record<string, string | undefined> {
  const env: Record<string, string | undefined> = { ...process.env };
  for (const k of Object.keys(env)) {
    if (/^(OPENAI|MODEL_API_KEY|GITHUB_TOKEN|GH_TOKEN|TOKEN|API_KEY|ANTHROPIC|AZURE_OPENAI)/i.test(k)) delete env[k];
  }
  env.APP_PNPM_STORE = process.env.APP_PNPM_STORE || env.APP_PNPM_STORE;
  for (const [k, v] of Object.entries(extra)) env[k] = v;
  return env;
}

export async function installAppDeps(root: string): Promise<{ ok: true } | { ok: false; error: string; detail?: string }> {
  const store = process.env.APP_PNPM_STORE || path.join(process.cwd(), 'var', 'pnpm-store');
  const env = cleanEnv({ APP_PNPM_STORE: store });
  const r = await runCmd('pnpm', ['install', '--frozen-lockfile', '--ignore-scripts', '--prefer-offline', '--store-dir', store], {
    cwd: root,
    env,
    timeoutMs: 300000,
  });
  if (r.code !== 0) {
    return { ok: false, error: 'APPLICATION_SETUP_FAILED', detail: (r.stderr || r.stdout).slice(0, 1000) };
  }
  return { ok: true };
}

export async function listAppFiles(root: string): Promise<string[]> {
  const out: string[] = [];
  async function walk(dir: string) {
    let entries: any[] = [];
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (e.name === '.git' || e.name === 'node_modules') continue;
      const full = path.join(dir, e.name);
      const rel = normRel(path.relative(root, full));
      if (e.isDirectory()) await walk(full);
      else if (e.isFile()) out.push(rel);
    }
  }
  await walk(root);
  return out.sort();
}

export async function getChangedFiles(root: string, baseSha: string): Promise<Record<string, string>> {
  const r = await runCmd('git', ['diff', '--name-only', baseSha, '--', 'src', 'public', 'tests'], { cwd: root, env: cleanEnv(), timeoutMs: 60000 });
  const names = (r.stdout || '')
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter(Boolean);
  const r2 = await runCmd('git', ['ls-files', '--others', '--exclude-standard', '--', 'src', 'public', 'tests'], {
    cwd: root,
    env: cleanEnv(),
    timeoutMs: 60000,
  });
  for (const n of (r2.stdout || '')
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter(Boolean))
    if (!names.includes(n)) names.push(n);
  const out: Record<string, string> = {};
  for (const name of names.sort()) {
    const n = normRel(name);
    if (!(n.startsWith('src/') || n.startsWith('public/') || n.startsWith('tests/'))) continue;
    const full = path.join(root, n);
    if (await exists(full)) {
      const buf = await fs.readFile(full);
      out[n] = buf.toString('utf8');
    }
  }
  return out;
}

export function makeEvidenceForSource(pathStr: string, from: number, to: number, lines: string[], contentHashSource: string): Evidence {
  const id = `source:${pathStr}:${from}-${to}:${shortHash(contentHashSource)}`;
  return { id, kind: 'source', value: { path: pathStr, from, lines } };
}

function outputLimit(obj: any, maxBytes: number): ToolResult {
  const raw = JSON.stringify(obj);
  if (byteLen(raw) > maxBytes) {
    return { ok: false, error: 'OUTPUT_LIMIT: request a narrower range', truncated: true };
  }
  return obj as ToolResult;
}

async function getFreePort(): Promise<number> {
  return await new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address() as any;
      srv.close(() => resolve(addr.port));
    });
    srv.on('error', reject);
  });
}

async function waitForHealth(url: string, timeoutMs: number): Promise<boolean> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const r = await fetch(url, { signal: AbortSignal.timeout(2000) });
      if (r.ok) return true;
    } catch {}
    await new Promise((r) => setTimeout(r, 300));
  }
  return false;
}

async function readJsonSafe(r: Response): Promise<any> {
  const t = await r.text();
  try {
    return JSON.parse(t);
  } catch {
    return t;
  }
}

async function verifyApp(root: string, event: SdkEvent, runId: string) {
  const port = await getFreePort();
  const dataDir = path.join(root, '.data', `verify-${randomUUID().slice(0, 8)}`);
  await ensureDir(dataDir);
  const env = cleanEnv({
    HOST: '127.0.0.1',
    PORT: String(port),
    DATA_DIR: dataDir,
    RELEASE: String((event as any).release || 'unknown'),
    RUN_ID: runId,
  });
  const child = spawn(process.execPath, ['src/server.ts'], { cwd: root, env, stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '';
  child.stdout.on('data', (d) => { out += String(d); if (out.length > 20000) out = out.slice(-20000); });
  child.stderr.on('data', (d) => { out += String(d); if (out.length > 20000) out = out.slice(-20000); });
  const base = `http://127.0.0.1:${port}`;
  try {
    const up = await waitForHealth(`${base}/health`, 20000);
    if (!up) {
      return {
        passed: false, targetPassed: false, controlsPassed: false, release: String((event as any).release || ''), runId,
        errors: 3, successes: 0, checks: [{ name: 'health', status: 0, passed: false }], detail: out.slice(-4000),
      };
    }
    const checks: Array<{ name: string; status: number; passed: boolean }> = [];
    const doGet = async (name: string, url: string) => {
      try {
        const r = await fetch(url, { headers: { 'x-run-id': runId }, signal: AbortSignal.timeout(10000) });
        const body = await readJsonSafe(r);
        return { name, status: r.status, body, ok: r.ok };
      } catch (e: any) {
        return { name, status: 0, body: String(e?.message || e), ok: false };
      }
    };
    const doPost = async (name: string, url: string, payload: unknown) => {
      try {
        const r = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', 'x-run-id': runId }, body: JSON.stringify(payload), signal: AbortSignal.timeout(10000) });
        const body = await readJsonSafe(r);
        return { name, status: r.status, body, ok: r.ok };
      } catch (e: any) {
        return { name, status: 0, body: String(e?.message || e), ok: false };
      }
    };

    const catalog = await doGet('control:catalog', `${base}/api/products`);
    const catalogPassed = catalog.ok && Array.isArray(catalog.body?.products) && catalog.body.products.length === 3;
    checks.push({ name: 'control:catalog', status: catalog.status, passed: catalogPassed });
    const products = Array.isArray(catalog.body?.products) ? catalog.body.products : [];
    const first = products[0] || { id: 1, price: 0 };

    const cart = await doGet('control:cart', `${base}/api/cart`);
    const cartPassed = cart.ok && cart.body?.total === first.price && Array.isArray(cart.body?.lines) && cart.body.lines.length === 1;
    checks.push({ name: 'control:cart', status: cart.status, passed: cartPassed });

    const coupon = await doPost('control:coupon', `${base}/api/orders`, { items: [{ productId: first.id, quantity: 1 }], coupon: 'WELCOME' });
    const couponPassed = coupon.ok && coupon.body?.total === Math.round(first.price * 0.9);
    checks.push({ name: 'control:coupon', status: coupon.status, passed: couponPassed });

    const controlsPassed = catalogPassed && cartPassed && couponPassed;

    const route = String((event as any)?.tags?.route || '');
    let targetChecks: Array<{ name: string; passed: boolean; status: number }> = [];

    if (route === '/api/search') {
      // read candidate searchUrl from public/api.js
      let searchUrlFn: (term: string) => string = (term) => `/api/search?q=${encodeURIComponent(term)}`;
      try {
        const apiJs = await fs.readFile(path.join(root, 'public', 'api.js'), 'utf8');
        // very small extraction: look for `/api/search?query=` or `/api/search?q=`
        const m = apiJs.match(/\/api\/search\?([a-zA-Z0-9_]+)=/);
        const param = m ? m[1] : 'query';
        searchUrlFn = (term) => `/api/search?${param}=${encodeURIComponent(term)}`;
      } catch {}
      for (const [i, term] of ['Книга', 'бЛоКнОт', 'not-a-product-739'].entries()) {
        const expectedIds = products.filter((p: any) => String(p.name || '').toLowerCase().includes(term.toLowerCase())).map((p: any) => p.id);
        const r = await doGet(`target:search:${i}`, `${base}${searchUrlFn(term)}`);
        const gotIds = Array.isArray(r.body?.products) ? r.body.products.map((p: any) => p.id) : null;
        const passed = r.ok && Array.isArray(gotIds) && gotIds.length === expectedIds.length && gotIds.every((v: any, idx: number) => v === expectedIds[idx]);
        targetChecks.push({ name: `target:search:${i}`, status: r.status, passed });
        checks.push({ name: `target:search:${i}`, status: r.status, passed });
      }
    } else if (route === '/api/cart') {
      for (let i = 0; i < 3; i++) {
        const r = await doGet(`target:cart:${i}`, `${base}/api/cart?saved=1`);
        const lines = r.body?.lines;
        const passed = r.ok && r.body?.total === first.price && Array.isArray(lines) && lines.length === 1 && lines[0]?.productId === first.id;
        targetChecks.push({ name: `target:cart:${i}`, status: r.status, passed });
        checks.push({ name: `target:cart:${i}`, status: r.status, passed });
      }
    } else if (route === '/api/orders') {
      for (const n of [1, 2, 3]) {
        const r = await doPost(`target:order:${n}`, `${base}/api/orders`, { items: [{ productId: first.id, quantity: n }] });
        const passed = r.ok && r.body?.total === first.price * n && Number.isInteger(r.body?.id);
        targetChecks.push({ name: `target:order:${n}`, status: r.status, passed });
        checks.push({ name: `target:order:${n}`, status: r.status, passed });
      }
    } else {
      return { passed: false, targetPassed: false, controlsPassed, release: String((event as any).release || ''), runId, errors: 3, successes: 0, checks, unsupportedRoute: route };
    }

    const successes = targetChecks.filter((c) => c.passed).length;
    const errors = targetChecks.filter((c) => !c.passed).length;
    const targetPassed = targetChecks.length === 3 && errors === 0;
    const passed = controlsPassed && targetPassed;
    return { passed, targetPassed, controlsPassed, release: String((event as any).release || ''), runId, errors, successes, checks };
  } finally {
    try { child.kill('SIGKILL'); } catch {}
  }
}

export async function executeToolCall(
  root: string,
  event: SdkEvent,
  name: string,
  args: any,
  opts: { mode: 'read' | 'repair'; outputBytes: number; baseSha: string; runId?: string },
): Promise<ToolResult> {
  try {
    if (name === 'read_event') {
      const evidence: Evidence = { id: `event:${String((event as any).event_id || 'unknown')}`, kind: 'event', value: event };
      return outputLimit({ ok: true, data: event, evidence: [evidence] }, opts.outputBytes);
    }
    if (name === 'list_files') {
      const all = await listAppFiles(root);
      const filtered = all.filter((p) => canRead(p));
      return outputLimit({ ok: true, data: filtered }, opts.outputBytes);
    }
    if (name === 'read_file') {
      const p = normRel(String(args?.path || ''));
      const denied = denyPath(p);
      if (denied || !canRead(p)) return { ok: false, error: 'PATH_DENIED' };
      const full = path.join(root, p);
      if (!inside(root, full)) return { ok: false, error: 'PATH_DENIED' };
      let stat;
      try { stat = await fs.stat(full); } catch { return { ok: false, error: 'PATH_DENIED' }; }
      if (!stat.isFile()) return { ok: false, error: 'PATH_DENIED' };
      if (stat.size > 128000) return { ok: false, error: 'FILE_LIMIT' };
      const raw = await fs.readFile(full, 'utf8');
      const allLines = raw.split(/\r?\n/);
      const from = args?.from == null ? 1 : Number(args.from);
      const to = args?.to == null ? Math.min(allLines.length, 80) : Number(args.to);
      if (!Number.isInteger(from) || !Number.isInteger(to) || from < 1 || to < from) return { ok: false, error: 'LINE_LIMIT' };
      if (to - from >= 80) return { ok: false, error: 'LINE_LIMIT' };
      const slice = allLines.slice(from - 1, to);
      const data = { path: p, from, lines: slice };
      const evidence = makeEvidenceForSource(p, from, to, slice, JSON.stringify({ p, from, to, slice }));
      return outputLimit({ ok: true, data, evidence: [evidence] }, opts.outputBytes);
    }
    if (name === 'write_file') {
      if (opts.mode !== 'repair') return { ok: false, error: 'TOOL_DENIED' };
      const p = normRel(String(args?.path || ''));
      const denied = denyPath(p);
      if (denied || !canWrite(p)) return { ok: false, error: 'PATH_DENIED' };
      const content = String(args?.content ?? '');
      if (byteLen(content) > 128000) return { ok: false, error: 'FILE_LIMIT' };
      const full = path.join(root, p);
      if (!inside(root, full)) return { ok: false, error: 'PATH_DENIED' };
      await ensureDir(path.dirname(full));
      await fs.writeFile(full, content, 'utf8');
      return outputLimit({ ok: true, data: { written: p } }, opts.outputBytes);
    }
    if (name === 'run_checks') {
      if (opts.mode !== 'repair') return { ok: false, error: 'TOOL_DENIED' };
      const env = cleanEnv();
      const test = await runCmd('make', ['test'], { cwd: root, env, timeoutMs: 180000 });
      let output = (test.stdout + '\n' + test.stderr).trim();
      let passed = test.code === 0;
      if (passed) {
        const lint = await runCmd('make', ['lint'], { cwd: root, env, timeoutMs: 180000 });
        output += '\n' + (lint.stdout + '\n' + lint.stderr).trim();
        passed = lint.code === 0;
      }
      if (output.length > 12000) output = output.slice(-12000);
      return outputLimit({ ok: true, data: { passed, output } }, opts.outputBytes);
    }
    if (name === 'verify_app') {
      if (opts.mode !== 'repair') return { ok: false, error: 'TOOL_DENIED' };
      const data = await verifyApp(root, event, opts.runId || `verify-${randomUUID().slice(0, 8)}`);
      const evidence: Evidence = { id: `verification:${data.runId}`, kind: 'verification', value: data };
      return outputLimit({ ok: true, data, evidence: [evidence] }, opts.outputBytes);
    }
    return { ok: false, error: 'TOOL_DENIED' };
  } catch (err: any) {
    return { ok: false, error: `TOOL_ERROR: ${String(err?.message || err).slice(0, 200)}` };
  }
}

export async function runChecksDirect(root: string) {
  const env = cleanEnv();
  const test = await runCmd('make', ['test'], { cwd: root, env, timeoutMs: 180000 });
  let output = (test.stdout + '\n' + test.stderr).trim();
  let passed = test.code === 0;
  if (passed) {
    const lint = await runCmd('make', ['lint'], { cwd: root, env, timeoutMs: 180000 });
    output += '\n' + (lint.stdout + '\n' + lint.stderr).trim();
    passed = lint.code === 0;
  }
  if (output.length > 12000) output = output.slice(-12000);
  return { passed, output };
}

export { verifyApp, runCmd, cleanEnv };
