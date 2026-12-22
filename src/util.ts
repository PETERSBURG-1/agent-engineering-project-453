import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';

export function sha256(s: string): string {
  return createHash('sha256').update(s).digest('hex');
}

export function shortHash(s: string): string {
  return sha256(s).slice(0, 12);
}

export function stableJson(v: unknown): string {
  return JSON.stringify(v);
}

export function isObject(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === 'object' && !Array.isArray(v);
}

export function asString(v: unknown): string {
  return typeof v === 'string' ? v : '';
}

export function trimText(s: string, max = 26000): string {
  if (Buffer.byteLength(s, 'utf8') <= max) return s;
  let out = s;
  while (Buffer.byteLength(out, 'utf8') > max) out = out.slice(0, Math.max(0, out.length - 1000));
  return out;
}

export function byteLen(s: string): number {
  return Buffer.byteLength(s, 'utf8');
}

export async function exists(p: string): Promise<boolean> {
  try { await fs.stat(p); return true; } catch { return false; }
}

export async function ensureDir(p: string) {
  await fs.mkdir(p, { recursive: true });
}

export function nowIso() { return new Date().toISOString(); }

export function sleep(ms: number) { return new Promise((r) => setTimeout(r, ms)); }

export function normalizePath(p: string): string {
  return p.replace(/\\/g, '/').replace(/^\.?\//, '');
}

export function relSrcPath(filename: string | undefined): string {
  const f = (filename || '').replace(/\\/g, '/');
  const m = f.match(/(?:^|\/)src\/(.+)$/);
  if (m) return m[1];
  const m2 = f.match(/(?:^|\/)(public|tests)\/(.+)$/);
  if (m2) return `${m2[1]}/${m2[2]}`;
  const parts = f.split('/').filter(Boolean);
  return parts.slice(-2).join('/') || f || 'unknown';
}

export function errorResult(code: string, extra: Record<string, unknown> = {}) {
  return { error: code, ...extra };
}
