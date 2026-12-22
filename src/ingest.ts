import { sha256 } from './util.js';
import type { Incident, SdkEvent } from './types.js';

function routeOf(e: SdkEvent): string {
  const tag = (e.tags as any)?.route;
  if (typeof tag === "string" && tag) return tag;
  const reqUrl = (e.request as any)?.url;
  if (typeof reqUrl === "string" && reqUrl) {
    try {
      return new URL(reqUrl, "http://x").pathname || "/unknown";
    } catch {
      return "/unknown";
    }
  }
  return "/unknown";
}

function firstAppFrame(e: SdkEvent) {
  const frames = e.exception?.values?.[0]?.stacktrace?.frames || [];
  const app = frames.filter((f) => f && f.in_app);
  return app.length ? app[app.length - 1] : frames[frames.length - 1] || {};
}

function framePath(frame: any): string {
  const f = String(frame?.filename || '').replace(/\\/g, '/');
  const m = f.match(/(?:^|\/)src\/(.+)$/);
  if (m) return m[1];
  const parts = f.split('/').filter(Boolean);
  return parts.slice(-2).join('/') || f || 'unknown';
}

function frameFunc(frame: any): string {
  return String(frame?.function || '?');
}

export function incidentKeyForEvent(e: SdkEvent): string {
  const route = routeOf(e);
  const type = String(e.exception?.values?.[0]?.type || 'Error');
  const frame = firstAppFrame(e);
  const file = framePath(frame);
  const fn = frameFunc(frame);
  return sha256(`${route}\n${type}\n${file}\n${fn}`).slice(0, 24);
}

export function ingestEvents(eventsText: string, filters?: { runId?: string; release?: string }) {
  const lines = String(eventsText ?? '').split(/\r?\n/).filter((l) => l.trim().length > 0);
  const rejected: Array<{ line: number; error: string }> = [];
  const seen = new Set<string>();
  const groups = new Map<string, Incident>();

  for (let i = 0; i < lines.length; i++) {
    const lineNo = i + 1;
    let parsed: any;
    try {
      parsed = JSON.parse(lines[i]);
    } catch (err: any) {
      rejected.push({ line: lineNo, error: `INVALID_JSON: ${err?.message || 'parse error'}` });
      continue;
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      rejected.push({ line: lineNo, error: 'INVALID_EVENT: expected object' });
      continue;
    }
    const event = parsed as SdkEvent;
    const eventId = String(event.event_id || '');
    if (!eventId) {
      rejected.push({ line: lineNo, error: 'INVALID_EVENT: missing event_id' });
      continue;
    }
    if (seen.has(eventId)) continue;
    if (filters?.runId && String((event.tags as any)?.run_id || '') !== filters.runId) continue;
    if (filters?.release && String(event.release || '') !== filters.release) continue;
    seen.add(eventId);

    const key = incidentKeyForEvent(event);
    const route = routeOf(event);
    const type = String(event.exception?.values?.[0]?.type || 'Error');
    const message = String(event.exception?.values?.[0]?.value || '');
    const existing = groups.get(key);
    if (existing) {
      existing.events.push(event);
    } else {
      groups.set(key, { key, route, type, message, events: [event] });
    }
  }

  return { incidents: [...groups.values()], rejected };
}
