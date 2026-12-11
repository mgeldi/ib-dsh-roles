import test from 'node:test';
import assert from 'node:assert/strict';
import { formatSelectionId, isSourceId, ownerOf, parseSelectionId } from '../../selection-id.js';

// The shapes of today's saved ids: model keys of the catalog and the two declared cloud models.
const KEYS = ['qwen3.8-flash-next-swift-1.5-strata-iq3-s-yarn-500k', 'qwen3.8-27b-ninfer-awq-gptq-dflash2-262k-nvfp4kv',
  'qwen3.8-flash-next-nvfp4-gptq-strata-yarn-1m', 'glm-5.3-flash-polystrata-iq2-s-128k', 'hermes-brain', 'a', 'A_b.c-1'];

test('a bare id is a model key of Inference Brain', () => {
  for (const key of KEYS) {
    assert.deepEqual(parseSelectionId(key), { source: 'ib', kind: 'model', name: key });
    assert.equal(ownerOf(key), 'ib');
  }
  assert.deepEqual(parseSelectionId('role'), { source: 'ib', kind: 'model', name: 'role' }, 'a key may spell a prefix; only the colon makes one');
  assert.deepEqual(parseSelectionId('cloud-opus'), { source: 'ib', kind: 'model', name: 'cloud-opus' });
});

test('role:<name> is a role of Inference Brain, cloud:<id> an endpoint of the cloud source', () => {
  assert.deepEqual(parseSelectionId('role:planner'), { source: 'ib', kind: 'role', name: 'planner' });
  assert.deepEqual(parseSelectionId('role:implementer-27b'), { source: 'ib', kind: 'role', name: 'implementer-27b' });
  assert.deepEqual(parseSelectionId('cloud:sonnet-5-5'), { source: 'cloud', kind: 'endpoint', name: 'sonnet-5-5' });
  assert.deepEqual(parseSelectionId('cloud:opus-5-5'), { source: 'cloud', kind: 'endpoint', name: 'opus-5-5' });
  assert.equal(ownerOf('role:planner'), 'ib');
  assert.equal(ownerOf('cloud:opus-5-5'), 'cloud');
});

test('a future source owns the ids that carry its id as the prefix', () => {
  assert.deepEqual(parseSelectionId('lab-server:coder-v2'), { source: 'lab-server', kind: 'endpoint', name: 'coder-v2' });
  assert.equal(ownerOf('lab-server:coder-v2'), 'lab-server');
});

test('ids round-trip through parse and format', () => {
  const ids = [...KEYS, ...KEYS.map(key => `role:${key}`), 'cloud:sonnet-5-5', 'cloud:opus-5-5', 'lab-server:coder-v2'];
  for (const id of ids) assert.equal(formatSelectionId(parseSelectionId(id)), id);
  assert.equal(formatSelectionId({ kind: 'role', name: 'planner' }), 'role:planner');
  assert.equal(formatSelectionId({ kind: 'model', name: 'hermes-brain' }), 'hermes-brain');
  assert.equal(formatSelectionId({ kind: 'model', source: 'ib', name: 'hermes-brain' }), 'hermes-brain');
  assert.equal(formatSelectionId({ kind: 'endpoint', source: 'cloud', name: 'opus-5-5' }), 'cloud:opus-5-5');
});

test('what is no selection id parses to null and is owned by nobody', () => {
  for (const id of ['', ':', 'role:', ':planner', 'cloud:', 'role:a:b', 'a:b:c', 'role:has space', 'has space', 'role:ü', 'ünï', 'line\nbreak',
    'Cloud:x', 'ib:x', '1x:y', 'x'.repeat(257), `role:${'x'.repeat(257)}`, undefined, null, 42, {}, ['cloud:x']]) {
    assert.equal(parseSelectionId(id), null, JSON.stringify(id));
    assert.equal(ownerOf(id), null, JSON.stringify(id));
  }
  assert.ok(parseSelectionId('x'.repeat(256)), 'the longest name');
});

test('format refuses parts that make no id or would read back as another kind', () => {
  for (const parts of [{ kind: 'role', name: 'a:b' }, { kind: 'role', name: '' }, { kind: 'model', name: 'x:y' }, { kind: 'model', name: 'a b' },
    { kind: 'endpoint', name: 'x' }, { kind: 'endpoint', source: 'role', name: 'x' }, { kind: 'endpoint', source: 'ib', name: 'x' },
    { kind: 'endpoint', source: 'Cloud', name: 'x' }, { kind: 'endpoint', source: 'cloud', name: 'x:y' }, { kind: 'source', source: 'cloud', name: 'x' }])
    assert.throws(() => formatSelectionId(parts), TypeError, JSON.stringify(parts));
});

test('a source id is a lowercase word that is not the role prefix', () => {
  for (const id of ['ib', 'cloud', 'lab-server', 'a1']) assert.equal(isSourceId(id), true, id);
  for (const id of ['role', '', 'Cloud', '1a', 'a b', 'a:b', 'x'.repeat(33), undefined, 7]) assert.equal(isSourceId(id), false, String(id));
});
