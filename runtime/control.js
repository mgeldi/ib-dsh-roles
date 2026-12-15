import http from "node:http";
import { curlControl } from "../sources/windows-control.js";

/**
 * Client for the Inference Brain daemon's control socket.
 *
 * The daemon speaks HTTP over a Unix socket in its runtime directory.
 * Two facts shape this client:
 * `POST /switch` returns once the replacement process is spawned, not once it
 * serves, and it ignores everything but `model`/`preset`/`port` — so waiting
 * for readiness is the caller's job, and per-launch server flags belong in the
 * Hermes catalog, not here.
 *
 * `GET /status` reports `startup.state`, which the daemon holds at
 * `restoring_cache` until a preserved prompt cache is back in the slot. Only
 * `ready` means the model can serve a warm prompt. `GET /models` is the
 * catalog inventory (`key`, `context`, `capabilities`, ...): the one place that
 * states what a catalog model can do, because the public `GET /v1/models`
 * list carries no ability field.
 */

export const CONTROL_UNAVAILABLE = "HERMES_CONTROL_UNAVAILABLE";

export class HermesControlError extends Error {
  constructor(message, code) {
    super(message);
    this.name = "HermesControlError";
    this.code = code;
  }
}

const MAX_RESPONSE_BYTES = 1024 * 1024;

function requestJson(socketPath, method, path, body, timeoutMs, signal) {
  if (process.platform === "win32") {
    return curlControl({ socketPath, path, body, timeoutMs, maxBytes: MAX_RESPONSE_BYTES, signal }).catch(error => {
      const code = signal?.aborted ? "ABORTED" : error.code === 7 ? CONTROL_UNAVAILABLE : undefined;
      throw new HermesControlError(`hermes control ${method} ${path} failed`, code);
    });
  }
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? undefined : JSON.stringify(body);
    const request = http.request(
      {
        socketPath,
        method,
        path,
        // The supervisor serves one request per connection. Node's default agent
        // pools sockets, so a pooled-but-closed one fails the next request with
        // ECONNRESET; an unpooled connection per call is both correct and cheap
        // over a unix socket.
        agent: false,
        headers: {
          accept: "application/json",
          connection: "close",
          ...(payload === undefined
            ? {}
            : {
                "content-type": "application/json",
                "content-length": Buffer.byteLength(payload),
              }),
        },
        timeout: timeoutMs,
      },
      (response) => {
        let text = "";
        let bytes = 0;
        response.setEncoding("utf8");
        response.on("data", (chunk) => {
          bytes += Buffer.byteLength(chunk);
          if (bytes > MAX_RESPONSE_BYTES) {
            request.destroy(new Error(`hermes control ${path} answered with more than ${MAX_RESPONSE_BYTES} bytes`));
            return;
          }
          text += chunk;
        });
        response.on("end", () => {
          if (response.statusCode !== 200) {
            reject(new HermesControlError(`hermes control ${method} ${path} answered ${response.statusCode}: ${text.trim()}`));
            return;
          }
          try {
            resolve(JSON.parse(text));
          } catch (error) {
            reject(new HermesControlError(`hermes control ${method} ${path} did not answer with JSON: ${error.message}`));
          }
        });
      },
    );
    request.on("timeout", () => {
      request.destroy(new HermesControlError(`hermes control ${method} ${path} timed out after ${timeoutMs}ms`));
    });
    request.on("error", (error) => {
      // A missing socket means the daemon is not running. That is a normal
      // state, not a defect: the caller falls back to dispatching unchanged.
      const code = error.code === "ENOENT" || error.code === "ECONNREFUSED" ? CONTROL_UNAVAILABLE : undefined;
      reject(error instanceof HermesControlError ? error : new HermesControlError(`hermes control ${method} ${path}: ${error.message}`, code));
    });
    // A single turn's signal outlives many status polls during a switch, so the
    // listener has to come off when the request settles or they accumulate on
    // that one signal.
    let onAbort;
    if (signal !== undefined) {
      if (signal.aborted) {
        request.destroy(new HermesControlError("aborted", "ABORTED"));
      } else {
        onAbort = () => request.destroy(new HermesControlError("aborted", "ABORTED"));
        signal.addEventListener("abort", onAbort, { once: true });
      }
    }
    request.on("close", () => {
      if (onAbort !== undefined) signal.removeEventListener("abort", onAbort);
    });
    if (payload !== undefined) request.write(payload);
    request.end();
  });
}

export class HermesControl {
  #socketPath;
  #timeoutMs;
  #switchTimeoutMs;

  constructor({ socketPath, timeoutMs = 5000, switchTimeoutMs = 300000 }) {
    this.#socketPath = socketPath;
    this.#timeoutMs = timeoutMs;
    this.#switchTimeoutMs = switchTimeoutMs;
  }

  get socketPath() {
    return this.#socketPath;
  }

  async status(signal) {
    return requestJson(this.#socketPath, "GET", "/status", undefined, this.#timeoutMs, signal);
  }

  /** The model inventory: `{ models: [{ key, context, capabilities, ... }], default_model, ... }`. */
  async models(signal) {
    return requestJson(this.#socketPath, "GET", "/models", undefined, this.#timeoutMs, signal);
  }

  /**
   * Ask for a model. Resolves when the supervisor has accepted and spawned it;
   * the caller still has to wait for readiness. Saving the outgoing cache and
   * releasing the GPU happen before this reply and need the longer switch budget.
   */
  async switchModel(modelKey, signal) {
    return requestJson(this.#socketPath, "POST", "/switch", { model: modelKey }, this.#switchTimeoutMs, signal);
  }
}

/** The model key the supervisor reports as running, or undefined. */
export function servedModel(status) {
  const model = status?.model;
  return typeof model === "string" && model.length > 0 ? model : undefined;
}

/**
 * `ready` is the only state that promises a warm prompt: Hermes reports
 * `restoring_cache` while it is loading a preserved slot back in.
 */
export function isReady(status) {
  return status?.startup?.state === "ready";
}
