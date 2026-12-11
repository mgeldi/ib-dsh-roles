// Mount the stock profile's one IB router and native picker entry.
import z from '@deepseek-ai/schemastery';
import { credentialRef } from '@deepseek-ai/dsh-credentials';
import { launchEnvironmentOf } from '@deepseek-ai/dsh-launch-environment';
import { LlmError } from '@deepseek-ai/dsh-llm';
import { assertUsableApiKey } from '../dsh/sdk.js';
import { IbCatalog, controlSocketPath } from '../sources/ib-catalog.js';
import { HermesControl } from './control.js';
import { GenericIbAdapter, GENERIC_PROVIDER } from './generic-adapter.js';
import { createRouteKeyRegistry } from './route-registry.js';
import { HermesRouter } from './router.js';

export const name = 'ib-role-routing';
export const inject = ['llm'];
export const Config = z.object({
  controlSocket: z.string(),
  baseURL: z.string(),
  apiKeyRef: z.string().role('credential-ref').default('HERMESBRAIN_API_KEY'),
});

export function apply(ctx, config) {
  // A migrated profile can keep its existing router for all of its routes.
  if (ctx.get('hermesRouting') !== undefined) return;
  if (config.baseURL !== undefined) {
    const url = new URL(config.baseURL);
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password)
      throw new Error('Inference Brain routing requires a host-configured HTTP endpoint.');
  }
  const socketPath = controlSocketPath({ configured: config.controlSocket });
  const catalog = new IbCatalog({ socketPath, ttlMs: 3000 });
  const control = new HermesControl({ socketPath });
  const keys = createRouteKeyRegistry(() => []);
  const router = new HermesRouter({ control, logger: ctx.logger });
  const ref = credentialRef(config.apiKeyRef);
  const resolveApiKey = async () => {
    const credentials = ctx.get('credentials');
    const hit = credentials ? (await credentials.resolve(ref))?.value : launchEnvironmentOf(ctx).get(ref)?.value;
    if (!hit) throw new LlmError('The Inference Brain route credential is unavailable.', 'MISSING_CREDENTIAL');
    return assertUsableApiKey(hit, GENERIC_PROVIDER, ref);
  };
  const adapter = new GenericIbAdapter({ catalog, control, router, baseURL: config.baseURL, resolveApiKey,
    resolveAttachments: () => ctx.get('attachments') });
  ctx.llm.registerAdapter([GENERIC_PROVIDER], adapter);
  ctx.provide('hermesRouting', Object.freeze({
    router,
    registerModelKeys(entries) {
      const remove = keys.register(entries);
      const update = () => router.replaceModelKeys(keys.modelKeys());
      const release = () => { remove(); update(); };
      release.replace = next => { remove.replace(next); update(); };
      update();
      return release;
    },
  }));
}
