import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { Script } from 'node:vm';

const source = (await readFile(new URL('../sidecar.js', import.meta.url), 'utf8'))
    .replace(/^import .*;$/gm, '').replace(/^export /gm, '');

function fixture(generate) {
    const state = { chatId: 'a', preset: 'Main', calls: [] };
    const getContext = () => ({
        chatId: state.chatId, mainApi: 'openai',
        async executeSlashCommandsWithOptions(command) {
            state.calls.push(command);
            if (command === '/preset') return { pipe: state.preset };
            if (command.startsWith('/preset ')) return { pipe: state.preset = JSON.parse(command.slice(8)) };
            if (command.startsWith('/gen ')) return generate(state);
            return {};
        },
    });
    const run = new Script(source + '\nrunSidecarGeneration').runInNewContext({ getContext });
    return { state, run };
}

test('empty or failed generations cannot become tracker text and always release the queue', async () => {
    for (const result of [{ pipe: ' ' }, { isError: true, errorMessage: 'failed' }]) {
        const { state, run } = fixture(() => result);
        await assert.rejects(run({ prompt: 'test', preset: 'Helper', storeAs: 'test' }));
        assert.equal(state.preset, 'Main');
        assert.ok(!state.calls.some(c => /^\/(inject|setvar)/.test(c)));
    }
});

test('a changed chat cancels post-processing and preserves the new preset', async () => {
    const { state, run } = fixture(s => {
        s.chatId = 'b';
        s.preset = 'Other';
        return { pipe: 'stale' };
    });
    await assert.rejects(run({ prompt: 'test', preset: 'Helper', inject: {}, storeAs: 'test' }), /chat changed/);
    assert.equal(state.preset, 'Other');
    assert.ok(!state.calls.some(c => /^\/(inject|setvar)/.test(c)));
});

test('ordinary generations wait for preset restoration and configured injections appear once', async () => {
    const seen = [];
    const { state, run } = fixture(s => { seen.push(s.preset); return { pipe: 'result' }; });
    await Promise.all([run({ prompt: 'first', preset: 'Helper', inject: { id: 'tracker' } }), run({ prompt: 'second' })]);
    assert.deepEqual(seen, ['Helper', 'Main']);
    assert.equal(state.calls.filter(c => c.startsWith('/inject')).length, 2);
});

test('failed work cannot block the next job or leave it on the helper preset', async () => {
    let calls = 0;
    const { state, run } = fixture(s => {
        if (++calls === 1) throw new Error('provider offline');
        return { pipe: s.preset };
    });
    const first = run({ prompt: 'first', preset: 'Helper' });
    const second = run({ prompt: 'second' });
    await assert.rejects(first, /provider offline/);
    assert.equal(await second, 'Main');
    assert.equal(state.preset, 'Main');
});
