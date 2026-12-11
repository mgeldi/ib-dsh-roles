// Tests use a stock DSH runtime, with no user profile dependencies.
import { createRequire } from 'node:module';
import { join } from 'node:path';

const hereRequire = createRequire(import.meta.url);
export const sdkAnchor = process.env.DSH_HOST_ROOT
  ? join(process.env.DSH_HOST_ROOT, 'package.json')
  : hereRequire.resolve('@deepseek-ai/dsh/package.json');
export const hostRequire = createRequire(sdkAnchor);
export const baseAnchor = hostRequire.resolve('@deepseek-ai/dsh-base/package.json');
export const webAnchor = hostRequire.resolve('@deepseek-ai/dsh-web-app/package.json');
const baseRequire = createRequire(baseAnchor);
export const storageDomainRequire = createRequire(baseRequire.resolve('@deepseek-ai/dsh-storage-domain/package.json'));
