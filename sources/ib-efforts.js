// The levels the role picker understands. Auto uses the actual backend default.
import { createHash } from 'node:crypto';

export const IB_EFFORTS = ['auto', 'off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];
export const AUTO_EFFORT = IB_EFFORTS[0];

const NATIVE_BACKENDS = new Set(['basalt', 'strata', 'polystrata']);

/** Scope remembered capabilities to the same configured artifact and engine install. */
export function effortKey(row) {
  return createHash('sha256').update(JSON.stringify([
    row.key, row.alias, row.backend_kind, row.backend_runtime, row.backend_program,
    row.local_path ?? row.file, row.artifact_bytes, row.source?.revision,
  ])).digest('hex');
}

/** Use the IB-assigned loopback port of the ready model. No model is loaded to inspect it. */
export function nativeEffortProbe(status, models) {
  const port = status?.backend_port;
  if (status?.startup?.state !== 'ready' || !Number.isSafeInteger(status.pid) ||
      !Number.isInteger(port) || port < 1 || port > 65535) return undefined;
  const row = Array.isArray(models) ? models.find(row => row?.key === status.model) : undefined;
  if (!row || !NATIVE_BACKENDS.has(row.backend_kind)) return undefined;
  const process = JSON.stringify([status.model, status.pid, status.pid_start_time, status.process_generation, port]);
  return { row, port, process, key: effortKey(row) };
}

/** Read the exact model's advertised choices. Unknown models never inherit tiers from another row. */
export function advertisedEfforts(document, row) {
  if (!Array.isArray(document?.data)) return undefined;
  const matches = document.data.filter(model => model?.id === (row.alias || row.key));
  if (matches.length !== 1 || matches[0].status?.value !== 'loaded') return undefined;
  const model = matches[0];
  if (row.backend_kind === 'basalt' && model.owned_by !== 'basalt') return undefined;
  const advertised = row.backend_kind === 'basalt' ? model.reasoning?.supported_efforts : model.supported_reasoning_efforts;
  if (!Array.isArray(advertised)) return [];
  const levels = new Set(advertised.map(value => value === 'none' ? 'off' : value));
  // Basalt normalizes max and xhigh to the same native request value on every dialect.
  if (row.backend_kind === 'basalt' && levels.has('xhigh')) levels.delete('max');
  const offered = IB_EFFORTS.slice(1).filter(level => levels.has(level));
  return offered.length === 0 ? [] : [AUTO_EFFORT, ...offered];
}

export function effortOnWire(level) {
  return level === 'off' ? 'none' : level;
}
