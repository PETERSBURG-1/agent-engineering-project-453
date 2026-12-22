import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { runStage } from '../dist/agent.js';

test('looping scripted model stops by limit', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'incident-agent-test-'));
  await fs.mkdir(path.join(root, 'src'), { recursive: true });
  await fs.writeFile(path.join(root, 'src', 'search.ts'), 'export const searchProducts = () => [];\n', 'utf8');
  const event = {
    event_id: 'e1',
    release: 'r1',
    tags: { route: '/api/search', run_id: 'run1', request_id: 'req1' },
    exception: { values: [{ type: 'Error', value: 'Missing required search parameter q', stacktrace: { frames: [{ filename: '/app/src/search.ts', function: 'searchProducts', lineno: 1, in_app: true }] } }] },
  };
  const replies = Array.from({ length: 200 }, () => ({ calls: [{ name: 'read_event', arguments: {} }] }));
  const result = await runStage({
    stage: 'investigate',
    root,
    event,
    incidentKey: 'k1',
    model: { provider: 'scripted', replies },
    config: { maxTurns: 5, maxToolCalls: 50, maxModelCalls: 40, timeoutMs: 30000 },
  });
  assert.notEqual(result.stop, 'COMPLETE');
  assert.match(result.stop, /TURN_BUDGET|TOOL_BUDGET|TIME_BUDGET/);
  assert.equal(result.report, null);
  assert.ok(result.calls > 0);
  assert.ok(result.turns > 0);
  await fs.rm(root, { recursive: true, force: true });
});
