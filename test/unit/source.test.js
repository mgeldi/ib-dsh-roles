import test from 'node:test';
import assert from 'node:assert/strict';
import { assertSource } from '../../sources/source.js';

const noop = () => {};
const source = (overrides = {}) => ({ id: 'ib', owns: noop, snapshot: noop, routeFor: noop, compactRouteFor: noop, compactRouteForRoute: noop, dispose: noop, ...overrides });

test('assertSource returns a complete source unchanged', () => {
  const complete = source();
  assert.equal(assertSource(complete), complete);
  assert.equal(assertSource(source({ id: 'lab-server' })).id, 'lab-server');
});

test('assertSource names every member that is wrong', () => {
  assert.throws(() => assertSource(source({ snapshot: undefined, dispose: 'later' })), error =>
    error instanceof TypeError && /"ib"/.test(error.message) && /snapshot must be a function/.test(error.message) && /dispose must be a function/.test(error.message));
  assert.throws(() => assertSource(source({ id: 'Cloud' })), /"Cloud".*id must be a source id/);
  assert.throws(() => assertSource(source({ id: 'role' })), /id must be a source id/);
  assert.throws(() => assertSource({}), /id must be a source id.*owns must be a function.*dispose must be a function/);
  for (const bad of [undefined, null, 'ib', 42]) assert.throws(() => assertSource(bad), TypeError);
});
