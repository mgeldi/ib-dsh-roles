import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { storageDomainRequire } from '../sdk-anchor.mjs';
import { EndpointsFileError, parseEndpointsFile, validateEndpoints } from '../../sources/endpoints-file.js';

const yaml = storageDomainRequire('js-yaml');
const fixture = name => readFile(new URL(`../fixtures/${name}`, import.meta.url), 'utf8');
const parse = text => parseEndpointsFile(text, yaml);

/** The `path: reason` of every problem of `text`; fails when the file is valid. */
function problemsOf(text) {
  try { parse(text); } catch (error) {
    assert.ok(error instanceof EndpointsFileError, `${error}`);
    assert.equal(error.name, 'EndpointsFileError');
    assert.equal(error.message.startsWith(describe(error.problems[0])), true);
    return error.problems.map(describe);
  }
  assert.fail('the file is valid');
}
const describe = ({ path, reason }) => (path ? `${path}: ${reason}` : reason);

const base = () => ({ version: 1, endpoints: [
  { id: 'anthropic', label: 'Anthropic API', protocol: 'anthropic-messages', apiKeyRef: 'ANTHROPIC_API_KEY',
    models: [{ id: 'opus-5-5', model: 'claude-opus-5-5', label: 'Claude Opus 5.5', reasoningEffort: 'xhigh' },
      { id: 'sonnet-5-5', model: 'claude-sonnet-5-5', label: 'Claude Sonnet 5.5' }] },
  { id: 'lab', label: 'Lab server', protocol: 'openai-completions', baseURL: 'http://127.0.0.1:9000/v1',
    models: [{ id: 'lab-coder', model: 'coder-v2', label: 'Lab Coder', context: 131072 }] }] });
/** JSON is YAML: the edited document goes in as JSON text. */
const edited = change => { const document = base(); change(document); return JSON.stringify(document); };
const expectProblems = (change, ...expected) => assert.deepEqual(problemsOf(edited(change)), expected);

test('the design example parses to the documented shape, with the slot default filled in', async () => {
  const file = parse(await fixture('endpoints-design.yaml'));
  assert.deepEqual(file, { version: 1, endpoints: [
    { id: 'anthropic', label: 'Anthropic API', protocol: 'anthropic-messages', baseURL: 'https://api.anthropic.com', apiKeyRef: 'ANTHROPIC_API_KEY',
      models: [{ id: 'opus-5-5', model: 'claude-opus-5-5', label: 'Claude Opus 5.5', reasoningEffort: 'xhigh', context: 1000000, maxOutput: 128000,
        vision: true, slots: ['orchestrator'] }] },
    { id: 'lab-server', label: 'Lab server', protocol: 'openai-completions', baseURL: 'http://127.0.0.1:9000/v1',
      models: [{ id: 'lab-coder', model: 'coder-v2', label: 'Lab Coder', context: 131072, slots: ['orchestrator', 'implementer'] }] }] });
});

test('the migrated file declares the two selections of the old settings', async () => {
  const file = parse(await fixture('endpoints-migrated.yaml'));
  assert.deepEqual(file.endpoints.map(e => [e.id, e.protocol, e.apiKeyRef]), [['anthropic', 'anthropic-messages', 'ANTHROPIC_API_KEY']]);
  assert.deepEqual(file.endpoints[0].models, [
    { id: 'opus-5-5', model: 'claude-opus-5-5', label: 'Claude Opus 5.5 · API · xhigh', reasoningEffort: 'xhigh', slots: ['orchestrator'] },
    { id: 'sonnet-5-5', model: 'claude-sonnet-5-5', label: 'Claude Sonnet 5.5 · API · xhigh', reasoningEffort: 'xhigh', slots: ['orchestrator'] }]);
});

test('a file without endpoints is valid and empty; optional keys that are not declared are absent', async () => {
  assert.deepEqual(parse(await fixture('endpoints-empty.yaml')), { version: 1, endpoints: [] });
  const [anthropic] = parse(JSON.stringify(base())).endpoints;
  assert.deepEqual(Object.keys(anthropic.models[1]).sort(), ['id', 'label', 'model', 'slots']);
  assert.equal('baseURL' in anthropic, false);
});

test('JSON is accepted and gives the same result as the YAML it equals', async () => {
  const fromYaml = parse(await fixture('endpoints-design.yaml'));
  assert.deepEqual(parse(JSON.stringify(fromYaml)), fromYaml);
  assert.deepEqual(parse(JSON.stringify(fromYaml, null, 2)), fromYaml);
  assert.deepEqual(parse('{"version":1,"endpoints":[]}'), { version: 1, endpoints: [] });
  assert.deepEqual(validateEndpoints({ version: 1, endpoints: [] }), { version: 1, endpoints: [] });
});

test('a file that is not YAML or JSON says where the reader stopped', () => {
  const [unclosed] = problemsOf('version: 1\nendpoints: [\n');
  assert.match(unclosed, /^kein gültiges YAML oder JSON \(Zeile \d+, Spalte \d+\): /);
  assert.match(problemsOf('version: 1\nversion: 1\nendpoints: []\n')[0], /^kein gültiges YAML oder JSON \(Zeile 2, Spalte 1\): /);
  assert.match(problemsOf('{"version": 1, "endpoints": [}')[0], /^kein gültiges YAML oder JSON \(Zeile 1, Spalte \d+\): /);
  assert.match(problemsOf('version: !!js/function x')[0], /^kein gültiges YAML oder JSON/);
});

test('the file itself must be an object with the two known keys', () => {
  for (const text of ['', '# only a comment\n', '[]', '"endpoints"', '42'])
    assert.deepEqual(problemsOf(text), ['die Datei muss ein Objekt mit version und endpoints enthalten'], JSON.stringify(text));
  expectProblems(d => { delete d.version; }, 'version: fehlt');
  expectProblems(d => { d.version = 2; }, 'version: muss die Zahl 1 sein');
  expectProblems(d => { d.version = '1'; }, 'version: muss die Zahl 1 sein');
  expectProblems(d => { delete d.endpoints; }, 'endpoints: fehlt');
  expectProblems(d => { d.endpoints = null; }, 'endpoints: fehlt');
  expectProblems(d => { d.endpoints = { id: 'a' }; }, 'endpoints: muss eine Liste sein');
  expectProblems(d => { d.endpoint = []; }, 'endpoint: unbekannter Schlüssel');
  expectProblems(d => { d.endpoints = [3]; }, 'endpoints[0]: muss ein Eintrag mit Schlüsseln sein');
});

test('an unknown key at any level is an error that names it', () => {
  expectProblems(d => { d.endpoints[0].apiKey = 'fixture-invalid-field'; }, 'endpoints[0].apiKey: unbekannter Schlüssel');
  expectProblems(d => { d.endpoints[1].models[0].temperature = 0.2; }, 'endpoints[1].models[0].temperature: unbekannter Schlüssel');
});

test('ids follow the pattern and are unique: endpoints among endpoints, models over the whole file', () => {
  for (const bad of ['', 'Opus', '-opus', '.x', 'a b', 'a:b', 'x'.repeat(65), 7])
    assert.equal(problemsOf(edited(d => { d.endpoints[0].id = bad; })).length, 1, String(bad));
  assert.deepEqual(problemsOf(edited(d => { d.endpoints[0].id = 'Bad'; })),
    ['endpoints[0].id: darf nur a-z, 0-9, ".", "_" und "-" enthalten, beginnt mit Buchstabe oder Ziffer, höchstens 64 Zeichen']);
  assert.equal(parse(edited(d => { d.endpoints[0].id = '0.a_b-c'.padEnd(64, 'z'); })).endpoints[0].id.length, 64);
  expectProblems(d => { d.endpoints[1].id = 'anthropic'; }, 'endpoints[1].id: doppelt (schon in endpoints[0].id)');
  expectProblems(d => { d.endpoints[0].models[1].id = 'opus-5-5'; }, 'endpoints[0].models[1].id: doppelt (schon in endpoints[0].models[0].id)');
  expectProblems(d => { d.endpoints[1].models[0].id = 'sonnet-5-5'; }, 'endpoints[1].models[0].id: doppelt (schon in endpoints[0].models[1].id)');
  expectProblems(d => { delete d.endpoints[0].id; }, 'endpoints[0].id: fehlt');
  expectProblems(d => { delete d.endpoints[1].models[0].id; }, 'endpoints[1].models[0].id: fehlt');
});

test('required keys are named when missing; null counts as missing; optional null counts as absent', () => {
  expectProblems(d => { delete d.endpoints[0].label; delete d.endpoints[0].protocol; }, 'endpoints[0].label: fehlt', 'endpoints[0].protocol: fehlt');
  expectProblems(d => { d.endpoints[0].models[0].label = null; }, 'endpoints[0].models[0].label: fehlt');
  expectProblems(d => { delete d.endpoints[0].models[1].model; }, 'endpoints[0].models[1].model: fehlt');
  expectProblems(d => { delete d.endpoints[0].models; }, 'endpoints[0].models: fehlt');
  expectProblems(d => { delete d.endpoints[1].baseURL; }, 'endpoints[1].baseURL: fehlt');
  expectProblems(d => { delete d.endpoints[1].models[0].context; }, 'endpoints[1].models[0].context: fehlt');
  const loose = parse(edited(d => { d.endpoints[0].apiKeyRef = null; d.endpoints[0].baseURL = null; d.endpoints[0].models[0].reasoningEffort = null; }));
  assert.equal('apiKeyRef' in loose.endpoints[0] || 'baseURL' in loose.endpoints[0] || 'reasoningEffort' in loose.endpoints[0].models[0], false);
});

test('labels and wire model names are bounded text', () => {
  const labelMessage = 'muss ein Text von höchstens 200 Zeichen ohne Steuerzeichen sein';
  for (const bad of ['', '   ', 'x'.repeat(201), 'two\nlines'])
    expectProblems(d => { d.endpoints[0].label = bad; }, `endpoints[0].label: ${labelMessage}`);
  expectProblems(d => { d.endpoints[0].models[0].label = 12; }, 'endpoints[0].models[0].label: muss eine Zeichenkette sein');
  for (const bad of ['', 'two words', 'tab\tname', 'x'.repeat(201)])
    expectProblems(d => { d.endpoints[0].models[0].model = bad; }, 'endpoints[0].models[0].model: muss ein Modellname ohne Leerzeichen sein');
  assert.equal(parse(edited(d => { d.endpoints[1].models[0].model = 'org/coder-v2:q4_K_M'; })).endpoints[1].models[0].model, 'org/coder-v2:q4_K_M');
});

test('protocol is one of the two', () => {
  expectProblems(d => { d.endpoints[0].protocol = 'openai-responses'; }, 'endpoints[0].protocol: muss einer von anthropic-messages, openai-completions sein');
  expectProblems(d => { d.endpoints[0].protocol = 3; }, 'endpoints[0].protocol: muss eine Zeichenkette sein');
});

test('baseURL is required for openai-completions and an address without credentials or parameters', () => {
  const message = 'muss eine http- oder https-Adresse ohne Zugangsdaten und ohne Parameter sein';
  for (const bad of ['api.anthropic.com', 'ftp://host/v1', 'http://user:pass@host/v1', 'https://token@host/v1', 'http://host/v1?key=abc', 'http://host/v1#frag', 'not a url'])
    expectProblems(d => { d.endpoints[0].baseURL = bad; }, `endpoints[0].baseURL: ${message}`);
  assert.equal(parse(edited(d => { d.endpoints[0].baseURL = 'https://gateway.example.net:8443/anthropic'; })).endpoints[0].baseURL, 'https://gateway.example.net:8443/anthropic');
  assert.equal('baseURL' in parse(edited(() => {})).endpoints[0], false);
});

test('apiKeyRef is the name of a variable, never a key; no problem repeats a value', () => {
  const message = 'muss der Name einer Variable sein (Buchstaben, Ziffern und "_"), nie ein Schlüssel';
  const secret = 'fixture-only-credential';
  expectProblems(d => { d.endpoints[0].apiKeyRef = secret; }, `endpoints[0].apiKeyRef: ${message}`);
  expectProblems(d => { d.endpoints[0].apiKeyRef = '9LIVES'; }, `endpoints[0].apiKeyRef: ${message}`);
  assert.equal(parse(edited(d => { d.endpoints[0].apiKeyRef = '_my_Key2'; })).endpoints[0].apiKeyRef, '_my_Key2');
  const all = problemsOf(edited(d => {
    d.endpoints[0].apiKeyRef = secret; d.endpoints[1].baseURL = `http://user:${secret}@host/v1`; d.endpoints[0].id = secret; d.endpoints[0].label = 3;
    d.endpoints[0].models[0].model = secret + ' two'; d.endpoints[1].models[0].vision = secret; d.endpoints[1].models[0].reasoningEffort = secret; }));
  assert.ok(all.length >= 6);
  assert.equal(all.join('\n').includes('SECRET'), false);
});

test('models is a non-empty list of models', () => {
  expectProblems(d => { d.endpoints[0].models = []; }, 'endpoints[0].models: muss mindestens ein Modell enthalten');
  expectProblems(d => { d.endpoints[0].models = 'opus'; }, 'endpoints[0].models: muss eine Liste sein');
  expectProblems(d => { d.endpoints[0].models = ['opus']; }, 'endpoints[0].models[0]: muss ein Eintrag mit Schlüsseln sein');
});

test('reasoningEffort is a level name on both protocols; an openai model without `efforts` offers the default list', () => {
  expectProblems(d => { d.endpoints[0].models[0].reasoningEffort = 'turbo'; }, 'endpoints[0].models[0].reasoningEffort: muss einer von minimal, low, medium, high, xhigh, max sein');
  expectProblems(d => { d.endpoints[0].models[0].reasoningEffort = 'off'; }, 'endpoints[0].models[0].reasoningEffort: muss einer von minimal, low, medium, high, xhigh, max sein');
  // An Anthropic model carries every level; the installed catalog decides which of them the model supports.
  for (const level of ['minimal', 'low', 'medium', 'high', 'xhigh', 'max'])
    assert.equal(parse(edited(d => { d.endpoints[0].models[1].reasoningEffort = level; })).endpoints[0].models[1].reasoningEffort, level);
  // An openai-completions model may declare an effort too; without `efforts` the default list applies.
  const openai = level => parse(edited(d => { d.endpoints[1].models[0].reasoningEffort = level; })).endpoints[1].models[0];
  for (const level of ['low', 'medium', 'high', 'xhigh', 'max'])
    assert.equal(openai(level).reasoningEffort, level);
  assert.equal('efforts' in openai('high'), false, 'the default list is not carried into the file');
  expectProblems(d => { d.endpoints[1].models[0].reasoningEffort = 'minimal'; }, 'endpoints[1].models[0].reasoningEffort: muss eine der Stufen aus efforts sein');
});

test('efforts declares the levels an openai-completions endpoint accepts, together with reasoningEffort', () => {
  const message = 'endpoints[1].models[0].efforts: muss eine Liste aus minimal, low, medium, high, xhigh, max sein, jede höchstens einmal';
  expectProblems(d => { d.endpoints[0].models[0].efforts = ['low']; }, 'endpoints[0].models[0].efforts: nur mit openai-completions möglich');
  expectProblems(d => { d.endpoints[1].models[0].efforts = ['low', 'high']; }, 'endpoints[1].models[0].efforts: nur zusammen mit reasoningEffort');
  for (const bad of [[], ['turbo'], ['low', 'low'], 'low', [1]])
    expectProblems(d => { d.endpoints[1].models[0].efforts = bad; d.endpoints[1].models[0].reasoningEffort = 'high'; }, message);
  // A declared list is carried in canonical order, lowest first; the effort must be one of its levels.
  const model = parse(edited(d => { d.endpoints[1].models[0].efforts = ['high', 'minimal', 'low']; d.endpoints[1].models[0].reasoningEffort = 'high'; })).endpoints[1].models[0];
  assert.deepEqual(model.efforts, ['minimal', 'low', 'high']);
  assert.equal(model.reasoningEffort, 'high');
  expectProblems(d => { d.endpoints[1].models[0].efforts = ['low', 'high']; d.endpoints[1].models[0].reasoningEffort = 'xhigh'; },
    'endpoints[1].models[0].reasoningEffort: muss eine der Stufen aus efforts sein');
  // A level outside the vocabulary is still a vocabulary problem; no problem repeats a value.
  const secret = 'fixture-only-credential';
  assert.deepEqual(problemsOf(edited(d => { d.endpoints[1].models[0].efforts = ['low', secret]; d.endpoints[1].models[0].reasoningEffort = 'high'; })), [message]);
  expectProblems(d => { d.endpoints[1].models[0].efforts = ['low']; d.endpoints[1].models[0].reasoningEffort = 'turbo'; },
    'endpoints[1].models[0].reasoningEffort: muss einer von minimal, low, medium, high, xhigh, max sein');
});

test('a model without reasoningEffort stays a non-reasoning model, whatever the protocol', () => {
  const [, lab] = parse(JSON.stringify(base())).endpoints;
  assert.deepEqual(Object.keys(lab.models[0]).sort(), ['context', 'id', 'label', 'model', 'slots']);
  assert.equal('reasoningEffort' in lab.models[0], false);
  assert.equal('efforts' in lab.models[0], false);
  expectProblems(d => { d.endpoints[1].models[0].efforts = ['low']; }, 'endpoints[1].models[0].efforts: nur zusammen mit reasoningEffort');
});

test('context and maxOutput are positive whole numbers, maxOutput within context', () => {
  const message = 'muss eine ganze Zahl größer als 0 sein';
  for (const bad of [0, -1, 1.5, '131072', true])
    expectProblems(d => { d.endpoints[1].models[0].context = bad; }, `endpoints[1].models[0].context: ${message}`);
  expectProblems(d => { d.endpoints[1].models[0].maxOutput = 0; }, `endpoints[1].models[0].maxOutput: ${message}`);
  expectProblems(d => { d.endpoints[1].models[0].maxOutput = 131073; }, 'endpoints[1].models[0].maxOutput: darf nicht größer als context sein');
  assert.equal(parse(edited(d => { d.endpoints[1].models[0].maxOutput = 131072; })).endpoints[1].models[0].maxOutput, 131072);
  assert.equal(parse(edited(d => { d.endpoints[0].models[0].context = 200000; })).endpoints[0].models[0].context, 200000);
});

test('vision is a boolean; slots is a list of the two slots, each once, default Orchestrator only', () => {
  expectProblems(d => { d.endpoints[0].models[0].vision = 'yes'; }, 'endpoints[0].models[0].vision: muss true oder false sein');
  assert.equal(parse(edited(d => { d.endpoints[0].models[0].vision = false; })).endpoints[0].models[0].vision, false);
  const message = 'muss eine Liste aus orchestrator und/oder implementer sein, jedes höchstens einmal';
  for (const bad of [[], ['worker'], ['orchestrator', 'orchestrator'], 'orchestrator', [1]])
    expectProblems(d => { d.endpoints[0].models[0].slots = bad; }, `endpoints[0].models[0].slots: ${message}`);
  assert.deepEqual(parse(edited(() => {})).endpoints[0].models[0].slots, ['orchestrator']);
  assert.deepEqual(parse(edited(d => { d.endpoints[0].models[0].slots = ['implementer']; })).endpoints[0].models[0].slots, ['implementer']);
  assert.deepEqual(parse(edited(d => { d.endpoints[0].models[0].slots = ['implementer', 'orchestrator']; })).endpoints[0].models[0].slots, ['implementer', 'orchestrator']);
});

test('every problem is collected; the message names the first and counts the rest', () => {
  const text = edited(d => { delete d.endpoints[0].label; delete d.endpoints[1].baseURL; delete d.endpoints[1].models[0].context; });
  assert.deepEqual(problemsOf(text), ['endpoints[0].label: fehlt', 'endpoints[1].baseURL: fehlt', 'endpoints[1].models[0].context: fehlt']);
  assert.throws(() => parse(text), { message: 'endpoints[0].label: fehlt (und 2 weitere Fehler)' });
  const two = edited(d => { delete d.endpoints[0].label; delete d.endpoints[1].baseURL; });
  assert.throws(() => parse(two), { message: 'endpoints[0].label: fehlt (und 1 weiterer Fehler)' });
});

test('the broken fixture reports the place the file-broken state shows', async () => {
  assert.deepEqual(problemsOf(await fixture('endpoints-broken.yaml')), ['endpoints[1].models[0].context: fehlt']);
});
