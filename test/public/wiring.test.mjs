import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import test from 'node:test';
import { hostRequire } from '../sdk-anchor.mjs';

const { applyEntryPatches, parseEntryYaml } = await import(pathToFileURL(
  hostRequire.resolve('@deepseek-ai/cordis-plugin-include'),
));
const webManifest = pathToFileURL(hostRequire.resolve('@deepseek-ai/dsh-web-app/package.json'));
const stockPatch = await readFile(new URL('./presets/standard.patch.yml', webManifest), 'utf8');
const localPatch = await readFile(new URL('../../cordis.patch.yml', import.meta.url), 'utf8');
const [upstream] = parseEntryYaml(stockPatch)[0].insert;
const warnings = [];
const { data } = applyEntryPatches([upstream], parseEntryYaml(localPatch), (...args) => warnings.push(args));
const row = id => data.find(entry => entry.id === id);
const childRow = (container, id) => container.config.plugins.find(entry => entry.id === id);
const groupRow = (container, group, id) => childRow(container, group).config.find(entry => entry.id === id);

test('the stock Standard preset retains native behavior outside role mode', () => {
  assert.deepEqual(warnings, []);
  const standard = structuredClone(row('preset-standard'));
  const nativeDelegate = groupRow(upstream, 'delegation', 'tool-subagent');
  const delegate = groupRow(standard, 'delegation', 'tool-subagent');
  const compaction = groupRow(standard, 'compaction', 'compaction-basic');
  const policy = childRow(standard, 'hermes-role-policy');
  const serial = childRow(standard, 'hermes-role-delegation');
  assert.equal(policy.name, 'ib-dsh-roles/policy');
  assert.equal(serial.name, 'ib-dsh-roles/delegation');
  assert.equal(delegate.disabled, true);
  assert.deepEqual(policy.config.legacyDelegation, nativeDelegate.config);
  assert.equal(compaction.name, 'ib-dsh-roles/compaction');
  assert.deepEqual(compaction.config.legacyCompaction, groupRow(upstream, 'compaction', 'compaction-basic').config ?? {});

  delete delegate.disabled;
  compaction.name = '@deepseek-ai/dsh-compaction-basic';
  delete compaction.config;
  standard.config.plugins = standard.config.plugins.filter(entry => entry !== policy && entry !== serial);
  assert.deepEqual(standard, upstream);
});

test('the public bundle keeps the existing selector and implementer IDs', () => {
  assert.equal(row('ib-role-routing').name, 'ib-dsh-roles/routing');
  assert.equal(row('hermes-roles').name, 'ib-dsh-roles');
  const implementer = row('preset-hermes-roles-implementer');
  assert.equal(implementer.config.id, 'hermes-roles-implementer');
  assert.equal(groupRow(implementer, 'compaction', 'compaction-basic').name, 'ib-dsh-roles/compaction');
  assert.equal(childRow(implementer, 'delegation'), undefined);
  for (const id of ['tool-bash', 'tool-pwsh', 'tool-fs', 'tool-fs-search']) {
    assert.deepEqual(childRow(implementer, id), childRow(upstream, id));
  }
});
