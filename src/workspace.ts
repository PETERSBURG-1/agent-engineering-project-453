import fs from 'node:fs/promises';
import fssync from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawn } from 'node:child_process';
import { randomUUID, createHash } from 'node:crypto';
import type { Evidence, RepositoryInput, SdkEvent, ToolResult } from './types.js';
import { ensureDir, exists, shortHash } from './util.js';

const READ_ALLOW_ROOT_FILES = new Set(['README.md', 'Makefile', 'package.json', 'tsconfig.json']);
const READ_ALLOW_DIRS = ['src', 'public', 'tests'];
const WRITE_ALLOW_DIRS = ['src', 'public', 'tests'];
const WRITE_DENY = new Set(['src/telemetry.ts']);

function isInside(root: string, target: string) {
  const rel = path.relative(root, target);
  return rel === '' || (!rel.startsWith('..' + path.sep) && rel !== '..' && !path.isAbsolute(rel));
}

function normRel(p: string): string {
  return p.replace(/\\/g, '/').replace(/^\/+/, '').replace(/^\.\//, '');
}

function denyPath(p: string): string | null {
  if (!p || p.includes('\0')) return 'PATH_DENIED';
  const n = normRel(p);
  if (!n || n.startsWith('..') || n.includes('/../') || path.isAbsolute(p)) return 'PATH_DENIED';
  if (n.split('/').includes('.git') || n.split('/').includes('node_modules') || n.split('/').includes('.env')) return 'PATH_DENIED';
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

function quoteArg(arg: string): string {
  if (!/[ \t"'`$&|<>()^%!]/.test(arg)) return arg;
  return `"${arg.replace(/"/g, '\\"')}"`;
}

async function runCmd(cmd: string, args: string[], opts: { cwd: string; env?: Record<string, string | undefined>; timeoutMs?: number; stdin?: string }) {
  return await new Promise<{ code: number | null; stdout: string; stderr: string; timedOut: boolean }>((resolve) => {
    const useShell = process.platform === 'win32';
    const child = spawn(cmd, useShell ? args.map(quoteArg) : args, {
      cwd: opts.cwd,
      env: opts.env,
      stdio: ['pipe', 'pipe', 'pipe'],
      shell: useShell,
    });
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    const timer = opts.timeoutMs ? setTimeout(() => { timedOut = true; child.kill('SIGKILL'); }, opts.timeoutMs) : null;
    child.stdout.on('data', (d) => { stdout += String(d); if (stdout.length > 200000) stdout = stdout.slice(0, 200000); });
    child.stderr.on('data', (d) => { stderr += String(d); if (stderr.length > 200000) stderr = stderr.slice(0, 200000); });
    child.on('error', (err) => {
      if (timer) clearTimeout(timer);
      resolve({ code: null, stdout, stderr: stderr + '\n' + String(err), timedOut });
    });
    child.on('close', (code) => {
      if (timer) clearTimeout(timer);
      resolve({ code, stdout, stderr, timedOut });
    });
    if (opts.stdin) child.stdin.write(opts.stdin);
    child.stdin.end();
  });
}

async function git(args: string[], cwd: string, env?: Record<string, string | undefined>) {
  const r = await runCmd('git', args, { cwd, env: { ...process.env, ...env }, timeoutMs: 120000 });
  if (r.code !== 0) throw new Error(`git ${args.join(' ')} failed: ${(r.stderr || r.stdout).trim()}`);
  return r.stdout.trim();
}

async function copyDir(src: string, dst: string) {
  await ensureDir(dst);
  const entries = await fs.readdir(src, { withFileTypes: true });
  for (const e of entries) {
    if (e.name === '.git' || e.name === 'node_modules') continue;
    const sp = path.join(src, e.name);
    const dp = path.join(dst, e.name);
    if (e.isDirectory()) await copyDir(sp, dp);
    else if (e.isFile()) await fs.copyFile(sp, dp);
  }
}

async function listFilesRecursive(root: string): Promise<string[]> {
  const out: string[] = [];
  async function walk(dir: string) {
    const entries = await fs.readdir(dir, { withFileTypes: true });
    for (const e of entries) {
      if (e.name === '.git' || e.name === 'node_modules') continue;
      const full = path.join(dir, e.name);
      const rel = normRel(path.relative(root, full));
      if (e.isDirectory()) await walk(full);
      else if (e.isFile()) out.push(rel);
    }
  }
  if (await exists(root)) await walk(root);
  return out.sort();
}

export type Workspace = {
  root: string;
  baseSha: string;
  sourceSha: string;
  cleanup: () => Promise<void>;
};

async function removeDir(target: string) {
  for (let attempt = 0; attempt < 10; attempt += 1) {
    try {
      await fs.rm(target, { recursive: true, force: true, maxRetries: 4, retryDelay: 200 });
      return;
    } catch (err: any) {
      const code = String(err?.code || '');
      if (!['EBUSY', 'EPERM', 'EACCES', 'ENOTEMPTY'].includes(code)) throw err;
      await new Promise((resolve) => setTimeout(resolve, 250 * (attempt + 1)));
    }
  }
  // On Windows an external process (antivirus/pnpm) may hold a file briefly;
  // cleanup must never mask the workflow result.
}

export async function createWorkspace(repository: RepositoryInput, event: SdkEvent): Promise<Workspace | { error: string; detail?: string }> {
  const id = randomUUID().slice(0, 8);
  const root = path.join(os.tmpdir(), `incident-ws-${id}`);
  await removeDir(root);
  await ensureDir(root);

  const sourceRef = (repository as any).ref ? String((repository as any).ref) : undefined;
  const eventRelease = event?.release ? String(event.release) : undefined;
  if ((repository as any).files && sourceRef && eventRelease && sourceRef !== eventRelease) {
    return { error: 'SOURCE_REF_MISMATCH' };
  }

  try {
    if ((repository as any).files && typeof (repository as any).files === 'object') {
      const files = (repository as any).files as Record<string, string>;
      for (const [p, content] of Object.entries(files)) {
        const n = normRel(p);
        const denied = denyPath(n);
        if (denied || n.split('/').includes('.git') || n.split('/').includes('node_modules') || n.startsWith('.env') || n === '.env') {
          return { error: 'PATH_DENIED', detail: n };
        }
        const full = path.join(root, n);
        if (!isInside(root, full)) return { error: 'PATH_DENIED', detail: n };
        await ensureDir(path.dirname(full));
        await fs.writeFile(full, content, 'utf8');
      }
      await git(['init'], root);
      await git(['config', 'user.email', 'agent@example.com'], root);
      await git(['config', 'user.name', 'Incident Agent'], root);
      await git(['add', '-A'], root);
      await git(['commit', '-m', 'base', '--allow-empty'], root);
      const baseSha = await git(['rev-parse', 'HEAD'], root);
      return {
        root,
        baseSha,
        sourceSha: sourceRef || eventRelease || baseSha,
        cleanup: () => removeDir(root),
      };
    }

    const url = String((repository as any).url || '');
    if (!url) return { error: 'INVALID_INPUT: repository.url or repository.files required' };
    // clone with LF line endings (matches Linux autograder and oxfmt --check)
    const cloneUrl = url;
    const r = await runCmd('git', ['-c', 'core.autocrlf=false', 'clone', cloneUrl, root], { cwd: os.tmpdir(), env: { ...process.env }, timeoutMs: 180000 });
    if (r.code !== 0) {
      // maybe local path
      const r2 = await runCmd('git', ['-c', 'core.autocrlf=false', 'clone', url, root], { cwd: os.tmpdir(), env: { ...process.env }, timeoutMs: 180000 });
      if (r2.code !== 0) return { error: 'APPLICATION_SETUP_FAILED', detail: (r2.stderr || r2.stdout || r.stderr || r.stdout).slice(0, 500) };
    }
    await runCmd('git', ['config', 'core.autocrlf', 'false'], { cwd: root, env: { ...process.env }, timeoutMs: 30000 });
    if (sourceRef) {
      await runCmd('git', ['-c', 'core.autocrlf=false', 'checkout', sourceRef], { cwd: root, env: { ...process.env }, timeoutMs: 120000 });
    }
    const baseSha = await git(['rev-parse', 'HEAD'], root);
    if (eventRelease && baseSha !== eventRelease) {
      // contract: SHA клона по url не равен event.release => SOURCE_REF_MISMATCH
      return { error: 'SOURCE_REF_MISMATCH' };
    }
    await git(['config', 'user.email', 'agent@example.com'], root);
    await git(['config', 'user.name', 'Incident Agent'], root);
    return {
      root,
      baseSha,
      sourceSha: sourceRef || baseSha,
      cleanup: () => removeDir(root),
    };
  } catch (err: any) {
    return { error: 'APPLICATION_SETUP_FAILED', detail: String(err?.message || err).slice(0, 500) };
  }
}
