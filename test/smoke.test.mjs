import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { ingestEvents } from '../dist/ingest.js';

test('ingest groups events by incident key', () => {
  const events = fs.readFileSync(new URL('../examples/events.jsonl', import.meta.url), 'utf8');
  const res = ingestEvents(events);
  assert.equal(res.rejected.length, 0);
  assert.equal(res.incidents.length, 3);
  const routes = res.incidents.map(i => i.route).sort();
  assert.deepEqual(routes, ['/api/cart', '/api/orders', '/api/search']);
});
