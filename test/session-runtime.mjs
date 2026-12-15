import * as session from '@deepseek-ai/dsh-session';
import Registry from '@deepseek-ai/dsh-session-projection';

const store = session.SessionStore ? session : await import('@deepseek-ai/dsh-session-store');
export const { SessionStore } = store;
export const sessionPlugins = !session.SessionStore
  ? [(await import('@deepseek-ai/dsh-session-data-persisted')).default, Registry]
  : [Registry];

export async function makeSession(ctx, id, events) {
  if (store.Session.create) return store.Session.create(id, events);
  const data = await ctx.sessionData.create(session.buildSessionHeader(id), { seed: events });
  return store.Session.fromData(data, { mode: 'write' });
}
