import { NativeSerial } from './dsh/sdk.js';

export const name = 'hermes-role-serial-delegation';
export const inject = NativeSerial.inject;
export const Config = NativeSerial.Config;

/** Add only where no legacy serial gate exists; reuse its FIFO unchanged. */
export function apply(ctx, config) {
  return NativeSerial.apply(ctx, { ...config, roleOnly: true });
}
