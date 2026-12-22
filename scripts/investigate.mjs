import fs from 'node:fs';

const inputPath = process.argv[2] || 'examples/run-input.json';
const base = process.env.AGENT_URL || `http://${process.env.HOST || '127.0.0.1'}:${process.env.PORT || '8080'}`;
const raw = fs.readFileSync(inputPath, 'utf8');
const input = JSON.parse(raw);
const body = { operation: 'run', input: { ...input, phase: input.phase || 'investigate' } };
const r = await fetch(`${base}/check`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
const text = await r.text();
try {
  const j = JSON.parse(text);
  const summary = {
    mode: j.mode,
    stop: j.stop,
    error: j.error,
    incidentKey: j.incidentKey,
    baseSha: j.baseSha,
    publication: j.publication,
    validationErrors: j.investigation?.validationErrors,
    calls: j.investigation?.calls,
    turns: j.investigation?.turns,
  };
  console.log(JSON.stringify(summary, null, 2));
  if (j.error || (j.stop && !['ISSUE_OPENED', 'INVESTIGATED', 'PR_OPENED', 'VERIFIED_LOCAL', 'DRY_RUN'].includes(j.stop))) process.exit(2);
} catch {
  console.log(text);
  process.exit(1);
}
