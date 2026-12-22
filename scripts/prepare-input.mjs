import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { shortHash } from '../dist/util.js';
import { incidentKeyForEvent } from '../dist/ingest.js';

const appDir = path.resolve(process.env.APP_DIR || '../incident-lab');
const eventsPath = process.env.APP_EVENTS || path.join(appDir, 'var', 'events.jsonl');
const outPath = process.env.OUTPUT || 'var/run-investigate.json';
const eventId = process.env.EVENT_ID || '40123510cd8e471f9bfe13b4b5517f47';
const phase = process.env.PHASE || 'investigate';
const fixtureDir = path.resolve(process.env.FIXTURE_DIR || 'scripts/fixtures/search-fix');

function git(args) {
  return execFileSync('git', args, { cwd: appDir, encoding: 'utf8' });
}

const ref = process.env.APP_REF || git(['rev-parse', 'HEAD']).trim();
const lines = fs.readFileSync(eventsPath, 'utf8').trim().split(/\r?\n/);
const events = lines.map((l) => JSON.parse(l));
const event = events.find((e) => e.event_id === eventId)
  || events.find((e) => e.release === ref && e.tags?.route === '/api/search');
if (!event) throw new Error(`Event ${eventId} not found in ${eventsPath}`);
if (event.release !== ref) throw new Error(`Event release ${event.release} != app ref ${ref}`);

const incidentKey = incidentKeyForEvent(event);
const exception = event.exception?.values?.[0] || {};
const route = String(event.tags?.route || '');

// Evidence ids are computed from exact git blobs (LF), matching toolops.makeEvidenceForSource.
function sourceEvidence(p, from, to) {
  const blob = git(['show', `${ref}:${p}`]);
  const slice = blob.split(/\r?\n/).slice(from - 1, to);
  const id = `source:${p}:${from}-${to}:${shortHash(JSON.stringify({ p, from, to, slice }))}`;
  return { id, path: p, from, to, code: slice.find((l) => l.includes('throw')) || slice.find((l) => l.includes('searchProducts(')) || '' };
}

const searchSrc = sourceEvidence('src/search.ts', 1, 15);
const serverSrc = sourceEvidence('src/server.ts', 70, 95);
const eventEvidence = `event:${event.event_id}`;

const report = {
  incidentKey,
  title: `${route} returns 500: ${exception.value || 'unhandled error'}`,
  facts: [
    {
      claim: `Sentry event on ${route} (${event.transaction || route}) has ${exception.type || 'Error'}: ${exception.value || ''}; release equals app SHA ${ref}.`,
      refs: [eventEvidence],
    },
    {
      claim: `searchProducts throws when the q parameter is missing: ${searchSrc.code.trim()}`,
      refs: [searchSrc.id],
    },
    {
      claim: `The /api/search handler calls searchProducts(url.searchParams) without validating q, so the error becomes a 500.`,
      refs: [serverSrc.id],
    },
  ],
  hypotheses: [
    {
      claim: 'The request omits the required q parameter and the app does not handle it at the route boundary (returns 500 instead of 4xx or an empty result).',
      refs: [eventEvidence, searchSrc.id, serverSrc.id],
      check: 'Call GET /api/search without q and with ?q=... and compare status codes.',
    },
  ],
  questions: [
    'Should a missing q return 400 or an empty search result?',
    'Are the frontend and backend using the same query parameter name?',
  ],
  action: 'Validate q at the /api/search boundary and add a regression test reproducing the original 500.',
  decision: 'repair',
};

let model;
if (process.env.MODEL_PROVIDER === 'openai' || (process.env.OPENAI_API_KEY && process.env.MODEL_PROVIDER !== 'scripted')) {
  model = { provider: 'openai', id: process.env.MODEL_ID || 'gpt-4.1-mini' };
} else if (process.env.MODEL_PROVIDER === 'compatible' || (process.env.MODEL_API_KEY && process.env.MODEL_BASE_URL)) {
  model = { provider: 'compatible', id: process.env.MODEL_ID || 'gpt-4.1-mini', baseUrl: process.env.MODEL_BASE_URL };
} else {
  const replies = [
    { calls: [{ name: 'read_event', arguments: {} }] },
    { calls: [{ name: 'read_file', arguments: { path: 'src/search.ts', from: 1, to: 15 } }] },
    { calls: [{ name: 'read_file', arguments: { path: 'src/server.ts', from: 70, to: 95 } }] },
    { report },
  ];
  if (phase === 'repair') {
    const fixture = (p) => fs.readFileSync(path.join(fixtureDir, p), 'utf8');
    const repairReport = {
      ...report,
      facts: [
        ...report.facts,
        {
          claim: 'The fix validates q at the public/api.js searchUrl and src/search.ts boundary, with a regression test in tests/search-regression.test.ts.',
          refs: [eventEvidence, searchSrc.id],
        },
      ],
      action: 'Use ?q= in searchUrl, return [] for a missing q, and cover both via a regression test.',
    };
    replies.push(
      { calls: [{ name: 'write_file', arguments: { path: 'public/api.js', content: fixture('public/api.js') } }] },
      { calls: [{ name: 'write_file', arguments: { path: 'src/search.ts', content: fixture('src/search.ts') } }] },
      { calls: [{ name: 'write_file', arguments: { path: 'tests/search-regression.test.ts', content: fixture('tests/search-regression.test.ts') } }] },
      { report: repairReport },
    );
  }
  model = { provider: 'scripted', replies };
}

const payload = {
  phase,
  repository: { url: 'https://github.com/PETERSBURG-1/incident-lab', ref },
  event,
  model,
  github: { repository: 'PETERSBURG-1/incident-lab', base: 'main' },
  config: { maxTurns: 25, maxToolCalls: 50, maxModelCalls: 40, timeoutMs: 600000 },
  statePath: 'var/incident-state.json',
};

fs.mkdirSync(path.dirname(outPath), { recursive: true });
fs.writeFileSync(outPath, JSON.stringify(payload, null, 2), 'utf8');
console.log(JSON.stringify({ output: outPath, phase, eventId: event.event_id, ref, incidentKey, modelProvider: model.provider }, null, 2));
