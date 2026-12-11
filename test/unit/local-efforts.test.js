import test from 'node:test';
import assert from 'node:assert/strict';
import { advertisedEfforts, effortKey, nativeEffortProbe, effortOnWire } from '../../sources/ib-efforts.js';

const row = { key: 'qwen', alias: 'served-qwen', backend_kind: 'basalt', backend_runtime: 'engine' };
const model = { id: row.alias, owned_by: 'basalt', status: { value: 'loaded' },
  reasoning: { supported_efforts: ['max', 'xhigh', 'high', 'medium', 'low', 'none'] } };

test('only the exact native model contributes its advertised efforts', () => {
  assert.deepEqual(advertisedEfforts({ data: [model] }, row), ['auto', 'off', 'low', 'medium', 'high', 'xhigh']);
  assert.equal(advertisedEfforts({ data: [{ ...model, id: 'other' }] }, row), undefined);
  assert.equal(advertisedEfforts({ data: [model, model] }, row), undefined);
  assert.equal(advertisedEfforts({ data: [{ ...model, owned_by: 'inference-brain' }] }, row), undefined);
  assert.equal(effortOnWire('off'), 'none');
});

test('PolyStrata publishes its own set, including distinct maximum and extra high levels', () => {
  const local = { ...row, backend_kind: 'polystrata' };
  const supported_reasoning_efforts = ['none', 'xhigh', 'max'];
  assert.deepEqual(advertisedEfforts({ data: [{ ...model, supported_reasoning_efforts }] }, local),
    ['auto', 'off', 'xhigh', 'max']);
  assert.deepEqual(advertisedEfforts({ data: [model] }, local), []);
});

test('only a ready IB model is inspected, and a different engine install has a different cache key', () => {
  const status = { model: row.key, backend_port: 18081, pid: 10, startup: { state: 'ready' } };
  const probe = nativeEffortProbe(status, [row]);
  assert.equal(probe.port, 18081);
  assert.equal(probe.key, effortKey(row));
  assert.equal(nativeEffortProbe({ ...status, backend_port: 65536 }, [row]), undefined);
  assert.equal(nativeEffortProbe({ ...status, startup: { state: 'loading' } }, [row]), undefined);
  assert.notEqual(effortKey(row), effortKey({ ...row, backend_runtime: 'other' }));
});
