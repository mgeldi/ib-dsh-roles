// The events the plugin listens to or folds, found in the installed runtime's own declarations. Cordis has no event
// registry to ask, so the text of the declarations is the contract: a rename shows here by the event's name.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { hostRequire } from '../sdk-anchor.mjs';

const EVENTS = [
  ['agent/created', '@deepseek-ai/dsh-agent', 'lib/types/runtime-types.d.ts', 'host.js, policy.js, compaction.js'],
  ['agent/disposed', '@deepseek-ai/dsh-agent', 'lib/types/runtime-types.d.ts', 'host.js, policy.js, compaction.js'],
  ['agent/status', '@deepseek-ai/dsh-agent', 'lib/types/runtime-types.d.ts', 'policy.js'],
  ['agent/request', '@deepseek-ai/dsh-agent', 'lib/types/runtime-types.d.ts', 'policy.js'],
  ['model/selection', '@deepseek-ai/dsh-agent', 'lib/types/types.d.ts', 'projections.js'],
  ['system-prompt/assemble', '@deepseek-ai/dsh-system-prompt', 'lib/types/index.d.ts', 'policy.js'],
  ['subagent/start', '@deepseek-ai/dsh-subagent', 'lib/types/lifecycle.d.ts', 'host.js'],
  ['subagent/end', '@deepseek-ai/dsh-subagent', 'lib/types/lifecycle.d.ts', 'host.js'],
  ['session/event', '@deepseek-ai/dsh-session', 'lib/types/index.d.ts', 'policy.js, compaction.js'],
  ['request/header', '@deepseek-ai/dsh-session', 'lib/types/types.d.ts', 'projections.js'],
  ['tools/change', '@deepseek-ai/dsh-tools', 'lib/types/events.d.ts', 'policy.js'],
];

for (const [event, pkg, file, usedBy] of EVENTS) {
  test(`${event} is declared by ${pkg} (used by ${usedBy})`, async () => {
    const root = dirname(hostRequire.resolve(`${pkg}/package.json`));
    const text = await readFile(join(root, file), 'utf8');
    assert.match(text, new RegExp(`['"]${event.replace(/[/]/g, '\\/')}['"]`, 'u'));
  });
}

test('the native launcher resolves the agent used by the role probe', () => {
  assert.ok(hostRequire.resolve('@deepseek-ai/dsh-agent'));
});
