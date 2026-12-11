// The declaration file of the endpoints outside Inference Brain (design 3.3): parse and validate, nothing else.
// Pure: the YAML reader is an argument (dsh/sdk.js owns it), so this module loads without the dsh runtime and
// the unit tests need no bootstrap. Every problem names its place (`endpoints[1].models[0].context: fehlt`) and
// never repeats a value, so a key typed into the wrong field cannot reach the dialog or a log.
const ID = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const KEY_REF = /^[A-Za-z_][A-Za-z0-9_]*$/;   // the NAME of a credential or environment variable
const CONTROL = /[\u0000-\u001f\u007f]/;
const PROTOCOLS = ['anthropic-messages', 'openai-completions'];
const SLOTS = ['orchestrator', 'implementer'];
const EFFORTS = ['minimal', 'low', 'medium', 'high', 'xhigh', 'max'];
export const DEFAULT_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];   // what an openai-completions model offers when it names no `efforts`
const FILE_KEYS = ['version', 'endpoints'];
const ENDPOINT_KEYS = ['id', 'label', 'protocol', 'baseURL', 'apiKeyRef', 'models'];
const MODEL_KEYS = ['id', 'model', 'label', 'reasoningEffort', 'efforts', 'context', 'maxOutput', 'vision', 'slots'];

const describe = ({ path, reason }) => (path ? `${path}: ${reason}` : reason);

/** Thrown for a file that is not valid; `problems` lists every `{ path, reason }`, the message names the first. */
export class EndpointsFileError extends Error {
  constructor(problems) {
    const more = problems.length - 1;
    super(describe(problems[0]) + (more === 0 ? '' : more === 1 ? ' (und 1 weiterer Fehler)' : ` (und ${more} weitere Fehler)`));
    this.name = 'EndpointsFileError';
    this.problems = problems;
  }
}

/**
 * Reads `text` (YAML or JSON) with `yaml` (js-yaml) and validates it.
 * @returns {{version: 1, endpoints: object[]}} every optional key left out when not declared, `slots` always present
 * @throws {EndpointsFileError}
 */
export function parseEndpointsFile(text, yaml) {
  let document;
  try { document = yaml.load(text, { schema: yaml.JSON_SCHEMA }); }
  catch (error) {
    if (error?.name !== 'YAMLException') throw error;
    const at = error.mark ? ` (Zeile ${error.mark.line + 1}, Spalte ${error.mark.column + 1})` : '';
    throw new EndpointsFileError([{ path: '', reason: `kein gültiges YAML oder JSON${at}: ${error.reason ?? 'Syntaxfehler'}` }]);
  }
  return validateEndpoints(document);
}

/** Validates an already parsed document; see parseEndpointsFile. */
export function validateEndpoints(document) {
  const problems = [];
  const bad = (path, reason) => { problems.push({ path, reason }); };
  const at = (path, key) => (path ? `${path}.${key}` : key);
  const isObject = node => node !== null && typeof node === 'object' && !Array.isArray(node);
  const shape = (node, path, keys) => {
    if (!isObject(node)) { bad(path, 'muss ein Eintrag mit Schlüsseln sein'); return false; }
    for (const key of Object.keys(node)) if (!keys.includes(key)) bad(at(path, key), 'unbekannter Schlüssel');
    return true;
  };
  // null (`key:` with no value) counts as absent.
  const field = (node, path, key, required) => {
    const value = node[key] ?? undefined;
    if (value === undefined && required) bad(at(path, key), 'fehlt');
    return value;
  };
  // The readers pass an absent value on silently: `field` has already said it is missing.
  const text = (value, path, test, reason) => {
    if (value === undefined) return undefined;
    if (typeof value !== 'string') { bad(path, 'muss eine Zeichenkette sein'); return undefined; }
    if (!test(value)) { bad(path, reason); return undefined; }
    return value;
  };
  const label = (value, path) => text(value, path, v => v.trim().length > 0 && v.length <= 200 && !CONTROL.test(v), 'muss ein Text von höchstens 200 Zeichen ohne Steuerzeichen sein');
  const name = (value, path) => text(value, path, v => ID.test(v), 'darf nur a-z, 0-9, ".", "_" und "-" enthalten, beginnt mit Buchstabe oder Ziffer, höchstens 64 Zeichen');
  const count = (value, path) => {
    if (value === undefined) return undefined;
    if (Number.isSafeInteger(value) && value > 0) return value;
    bad(path, 'muss eine ganze Zahl größer als 0 sein');
    return undefined;
  };
  const baseURL = (value, path) => text(value, path, v => {
    try { const url = new URL(v); return ['http:', 'https:'].includes(url.protocol) && !url.username && !url.password && !url.search && !url.hash; }
    catch { return false; }
  }, 'muss eine http- oder https-Adresse ohne Zugangsdaten und ohne Parameter sein');
  const apiKeyRef = (value, path) => text(value, path, v => KEY_REF.test(v), 'muss der Name einer Variable sein (Buchstaben, Ziffern und "_"), nie ein Schlüssel');
  const oneOf = (value, path, allowed) => text(value, path, v => allowed.includes(v), `muss einer von ${allowed.join(', ')} sein`);
  const slots = (value, path) => {
    if (value === undefined) return ['orchestrator'];
    if (Array.isArray(value) && value.length > 0 && value.every(slot => SLOTS.includes(slot)) && new Set(value).size === value.length) return [...value];
    bad(path, 'muss eine Liste aus orchestrator und/oder implementer sein, jedes höchstens einmal');
    return undefined;
  };
  const unique = (seen, value, path) => {
    if (value === undefined) return;
    if (seen.has(value)) bad(path, `doppelt (schon in ${seen.get(value)})`);
    else seen.set(value, path);
  };

  const endpointIds = new Map(), modelIds = new Map();
  const model = (node, path, protocol) => {
    if (!shape(node, path, MODEL_KEYS)) return undefined;
    const id = name(field(node, path, 'id', true), at(path, 'id'));
    unique(modelIds, id, at(path, 'id'));
    const wire = text(field(node, path, 'model', true), at(path, 'model'), v => v.length > 0 && v.length <= 200 && !/\s/.test(v) && !CONTROL.test(v), 'muss ein Modellname ohne Leerzeichen sein');
    const modelLabel = label(field(node, path, 'label', true), at(path, 'label'));
    const effort = field(node, path, 'reasoningEffort', false);
    const effortLevel = oneOf(effort, at(path, 'reasoningEffort'), EFFORTS);
    // `efforts` names the levels an openai-completions endpoint accepts; `reasoningEffort` must be one of them.
    // An anthropic model carries no `efforts`: its levels come from the installed catalog, not from the file.
    const declaredEfforts = field(node, path, 'efforts', false);
    let offeredEfforts;
    if (declaredEfforts !== undefined) {
      if (protocol !== 'openai-completions') bad(at(path, 'efforts'), 'nur mit openai-completions möglich');
      else if (effort === undefined) bad(at(path, 'efforts'), 'nur zusammen mit reasoningEffort');
      else if (!Array.isArray(declaredEfforts) || declaredEfforts.length === 0
        || !declaredEfforts.every(level => EFFORTS.includes(level)) || new Set(declaredEfforts).size !== declaredEfforts.length)
        bad(at(path, 'efforts'), 'muss eine Liste aus minimal, low, medium, high, xhigh, max sein, jede höchstens einmal');
      else {
        offeredEfforts = EFFORTS.filter(level => declaredEfforts.includes(level));   // canonical order, lowest first
        if (effortLevel !== undefined && !offeredEfforts.includes(effortLevel)) bad(at(path, 'reasoningEffort'), 'muss eine der Stufen aus efforts sein');
      }
    } else if (protocol === 'openai-completions' && effortLevel !== undefined && !DEFAULT_EFFORTS.includes(effortLevel))
      bad(at(path, 'reasoningEffort'), 'muss eine der Stufen aus efforts sein');
    const context = count(field(node, path, 'context', protocol === 'openai-completions'), at(path, 'context'));
    const maxOutput = count(field(node, path, 'maxOutput', false), at(path, 'maxOutput'));
    if (context !== undefined && maxOutput !== undefined && maxOutput > context) bad(at(path, 'maxOutput'), 'darf nicht größer als context sein');
    const visionValue = field(node, path, 'vision', false);
    if (visionValue !== undefined && typeof visionValue !== 'boolean') bad(at(path, 'vision'), 'muss true oder false sein');
    const modelSlots = slots(field(node, path, 'slots', false), at(path, 'slots'));
    return { id, model: wire, label: modelLabel,
      ...(effortLevel === undefined ? {} : { reasoningEffort: effortLevel }), ...(offeredEfforts === undefined ? {} : { efforts: offeredEfforts }),
      ...(context === undefined ? {} : { context }),
      ...(maxOutput === undefined ? {} : { maxOutput }), ...(typeof visionValue === 'boolean' ? { vision: visionValue } : {}), slots: modelSlots };
  };
  const endpoint = (node, path) => {
    if (!shape(node, path, ENDPOINT_KEYS)) return undefined;
    const id = name(field(node, path, 'id', true), at(path, 'id'));
    unique(endpointIds, id, at(path, 'id'));
    const endpointLabel = label(field(node, path, 'label', true), at(path, 'label'));
    const protocol = oneOf(field(node, path, 'protocol', true), at(path, 'protocol'), PROTOCOLS);
    const url = baseURL(field(node, path, 'baseURL', protocol === 'openai-completions'), at(path, 'baseURL'));
    const ref = apiKeyRef(field(node, path, 'apiKeyRef', false), at(path, 'apiKeyRef'));
    const list = field(node, path, 'models', true);
    let models = [];
    if (list !== undefined) {
      if (!Array.isArray(list)) bad(at(path, 'models'), 'muss eine Liste sein');
      else if (list.length === 0) bad(at(path, 'models'), 'muss mindestens ein Modell enthalten');
      else models = list.map((item, index) => model(item, `${at(path, 'models')}[${index}]`, protocol));
    }
    return { id, label: endpointLabel, protocol, ...(url === undefined ? {} : { baseURL: url }), ...(ref === undefined ? {} : { apiKeyRef: ref }), models };
  };

  if (!isObject(document)) bad('', 'die Datei muss ein Objekt mit version und endpoints enthalten');
  else if (shape(document, '', FILE_KEYS)) {
    const version = field(document, '', 'version', true);
    if (version !== undefined && version !== 1) bad('version', 'muss die Zahl 1 sein');
    const list = field(document, '', 'endpoints', true);
    if (list !== undefined && !Array.isArray(list)) bad('endpoints', 'muss eine Liste sein');
    else if (list !== undefined) {
      const endpoints = list.map((item, index) => endpoint(item, `endpoints[${index}]`));
      if (problems.length === 0) return { version: 1, endpoints };
    }
  }
  throw new EndpointsFileError(problems);
}
