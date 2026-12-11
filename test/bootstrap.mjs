// Tests resolve the SDK from the stock host's installed dependency tree.
import { readFileSync } from 'node:fs';
import { createRequire, registerHooks } from 'node:module';
import { pathToFileURL } from 'node:url';
import { sdkAnchor } from './sdk-anchor.mjs';

const queue = [sdkAnchor];
const visited = new Set(queue);
const parentOf = new Map();
for (const anchor of queue) {
  const { dependencies, peerDependencies } = JSON.parse(readFileSync(anchor, 'utf8'));
  const require = createRequire(anchor);
  for (const name of Object.keys({ ...dependencies, ...peerDependencies })) {
    if (!name.startsWith('@deepseek-ai/') && !name.startsWith('@earendil-works/')) continue;
    let manifest;
    try { manifest = require.resolve(name + '/package.json'); }
    catch (error) {
      if (error.code === 'MODULE_NOT_FOUND' || error.code === 'ERR_PACKAGE_PATH_NOT_EXPORTED') continue;
      throw error;
    }
    if (!parentOf.has(name)) parentOf.set(name, pathToFileURL(anchor).href);
    if (!visited.has(manifest)) {
      visited.add(manifest);
      queue.push(manifest);
    }
  }
}

const piAiAnchor = createRequire(sdkAnchor).resolve('@deepseek-ai/dsh-llm-pi-ai/package.json');
parentOf.set('@earendil-works/pi-ai', pathToFileURL(piAiAnchor).href);

const pluginRoot = new URL('../', import.meta.url).href;
registerHooks({ resolve(specifier, context, nextResolve) {
  if (!context.parentURL?.startsWith(pluginRoot)) return nextResolve(specifier, context);
  const dependency = specifier.split('/').slice(0, 2).join('/');
  const parentURL = parentOf.get(dependency);
  return nextResolve(specifier, parentURL === undefined ? context : { ...context, parentURL });
} });

// The CJS client and ESM host tests both use this module in the same process.
await import('../selection-id.js');
