const { test } = require('node:test');
const assert = require('node:assert/strict');
const { contextText, speedText, engineText, factsText, ellipsize, nameOfId, displayName, shortName, shortNameOfId, matchesQuery } = require('../../client/format.cjs');

test('context reads in decimal thousands: 262K, 524K, 1M; both 1,000,000 and 1,048,576 are 1M', () => {
  assert.equal(contextText(262144), '262K');
  assert.equal(contextText(524288), '524K');
  assert.equal(contextText(131072), '131K');
  assert.equal(contextText(200000), '200K');
  assert.equal(contextText(1000000), '1M');
  assert.equal(contextText(1048576), '1M');
  assert.equal(contextText(1500000), '1,5M');
  assert.equal(contextText(999600), '1M', '1000K is not written');
  assert.equal(contextText(512), '512');
  assert.equal(contextText(0), undefined);
  assert.equal(contextText(undefined), undefined);
  assert.equal(contextText(NaN), undefined);
});

test('speed is the measured rate, else the tier word, else nothing', () => {
  assert.equal(speedText({ speedTps: 193.4, speedTier: 'fast' }), '≈ 193 tok/s');
  assert.equal(speedText({ speedTier: 'very-fast' }), 'sehr schnell');
  assert.equal(speedText({ speedTier: 'fast' }), 'schnell');
  assert.equal(speedText({ speedTier: 'medium' }), 'mittel');
  assert.equal(speedText({ speedTier: 'slow' }), 'langsam');
  assert.equal(speedText({ speedTier: 'unknown' }), undefined);
  assert.equal(speedText({}), undefined);
});

test('the facts line: context, speed, images only when true, engine', () => {
  assert.equal(factsText({ context: 1048576, speedTps: 206, vision: true, engine: 'strata' }), '1M Kontext · ≈ 206 tok/s · Bilder · Strata');
  assert.equal(factsText({ context: 262144, vision: false, engine: 'ninfer' }), '262K Kontext · NInfer');
  assert.equal(factsText({ context: 131072, engine: 'llama-cpp', speedTier: 'medium' }), '131K Kontext · mittel · llama.cpp');
  assert.equal(factsText({ context: 1000000, vision: true, engine: 'api' }), '1M Kontext · Bilder · API');
  assert.equal(factsText({}), '');
  assert.equal(engineText('somethingnew'), 'somethingnew');
  assert.equal(engineText(''), undefined);
});

test('short names: no HB prefix, two parts, at most 24 characters, the variant survives', () => {
  const model = label => ({ kind: 'model', label });
  assert.equal(shortName(model('HB · Qwen 27B AWQ+GPTQ · 262K · NVFP4 KV · Vision')), 'Qwen 27B AWQ+GPTQ · 262K');
  assert.equal(shortName(model('HB · Swift 1.5 IQ3_S Strata · YaRN 1M')), 'Swift 1.5 IQ3… · YaRN 1M');
  assert.equal(shortName(model('HB · Swift 1.5 IQ3_S Strata · 262K · Vision')), 'Swift 1.5 IQ3_S… · 262K');
  assert.equal(shortName(model('HB · Gemma 4 27B · Q5_K_M · 128K')), 'Gemma 4 27B · Q5_K_M');
  assert.equal(shortName(model('Plain model')), 'Plain model');
  assert.equal(shortName(model('HB · A very long single part name that goes on and on')).length, 24);
  for (const label of ['HB · Swift 1.5 IQ3_S Strata · YaRN 1M', 'HB · Qwen 35B A3B · Q4_K_M · 131K', 'HB · A · B · C']) assert.ok([...shortName(model(label))].length <= 24);
  // An endpoint keeps its name, while a role prefers its model.
  assert.equal(shortName({ kind: 'role', label: 'planner' }), 'planner');
  const qwen = { kind: 'role', label: 'qwen4-262k', targetLabel: 'Qwen4 35B A3B · Basalt NVFP4' };
  assert.equal(displayName(qwen), 'Qwen4 35B A3B · Basalt NVFP4');
  assert.equal(shortName(qwen), 'Qwen4 35B A3B');
  assert.equal(shortName({ kind: 'endpoint', label: 'Claude Opus 5.5 · xhigh' }), 'Claude Opus 5.5 · xhigh');
  assert.equal(shortName(undefined), '');
  assert.equal(ellipsize('abcdef', 4), 'abc…');
  assert.equal(ellipsize('abc', 4), 'abc');
});

test('nameOfId agrees with the selection id grammar', async () => {
  const { parseSelectionId } = await import('../../selection-id.js');
  for (const id of ['role:planner', 'qwen3.8-flash-next-swift-1.5-strata-iq3-s-262k', 'cloud:opus-5-5', 'lab:coder-v2']) assert.equal(nameOfId(id), parseSelectionId(id).name, id);
  assert.equal(shortNameOfId('role:planner'), 'planner');
  assert.equal([...shortNameOfId('qwen3.8-flash-next-swift-1.5-strata-iq3-s-yarn-1m')].length, 24);
});

test('search matches every word in any order, ignoring case, across identity and model facts', () => {
  const entry = { id: 'qwen3.8-27b-ninfer-awq-gptq-dflash2-262k-nvfp4kv', label: 'HB · Qwen 27B AWQ+GPTQ · 262K · NVFP4 KV · Vision' };
  assert.ok(matchesQuery(entry, ''));
  assert.ok(matchesQuery(entry, '27B'));
  assert.ok(matchesQuery(entry, 'nvfp4 qwen'));
  assert.ok(matchesQuery(entry, 'dflash2'), 'the key counts');
  assert.ok(!matchesQuery(entry, '27b swift'));
  assert.ok(!matchesQuery(entry, 'zzz'));
  assert.ok(matchesQuery(entry, '   qwen   '));
  const role = { id: 'role:qwen4-262k', label: 'qwen4-262k', targetKey: 'qwen35-local',
    targetLabel: 'Qwen4 35B A3B', engine: 'basalt', context: 1048576, vision: true };
  for (const query of ['qwen4-262k', 'qwen35-local bilder', '35B 1M basalt']) assert.ok(matchesQuery(role, query), query);
});
