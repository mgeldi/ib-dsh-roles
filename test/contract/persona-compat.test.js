import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { assembleContextFor } from '@deepseek-ai/dsh-agent';
import { renderPrompt, renderContextSnapshot } from '@deepseek-ai/dsh-system-prompt';
import * as Persona from '@deepseek-ai/dsh-persona';
import { fixture, MODEL } from '../strata-models/native-fixture.mjs';

test('alpha.2 rejects cwd persona templates before inference and supplies the directory as required literal context', async () => {
  const f = await fixture({ pin: false, includeSubagent: false, parentProgram: () => [] });
  try {
    const legacy = await f.preset.ctx.plugin(Persona, { prefix: 'You are {{model}}, working in {{cwd}}.' });
    const agent = await f.agent('persona-compat');
    await assert.rejects(async () => renderPrompt(await agent.ctx.systemPrompt.assemble(assembleContextFor(agent))),
      error => /unknown prompt variable.*cwd/i.test(error.message) && /deployment:persona-prefix/.test(error.message)
        && /registered variables: provider, model/.test(error.message));
    assert.equal(f.adapter.requests.length, 0);
    await legacy.dispose();
    await f.preset.ctx.plugin(Persona, { prefix: 'You are {{model}}.' });
    const directory = join(f.root, 'literal-{{cwd}}');
    await mkdir(directory);
    await f.ctx.workingDirectory.set(agent, directory);
    const assembly = await agent.ctx.systemPrompt.assemble(assembleContextFor(agent));
    assert.equal(renderPrompt(assembly), `You are ${MODEL}.`);
    assert.equal(assembly.variables.cwd, undefined);
    assert.ok(assembly.contexts.some(context => context.name === 'working-directory:current' && context.interpolate === false));
    assert.ok(renderContextSnapshot(assembly).includes(JSON.stringify(directory)));
    assert.ok(renderContextSnapshot(assembly).includes('literal-{{cwd}}'));
    assert.equal(f.adapter.requests.length, 0);
  } finally { await f.dispose(); }
});
