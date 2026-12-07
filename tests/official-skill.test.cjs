const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const builtin = require('../src/automation/builtin-skill.json');
const { contentVersion, validateOfficialSkill } = require('../desktop/skills/official-package.cjs');
const { createSkillStore } = require('../desktop/skills/store.cjs');
const { skillPackage } = require('../desktop/skills/package.cjs');
const future = minor => (Number(builtin.releaseVersion.split('.')[0]) + 1) + '.' + minor + '.0';

function edition(releaseVersion, marker = releaseVersion, contractVersion = builtin.contractVersion) {
    const next = structuredClone(builtin);
    next.releaseVersion = releaseVersion; next.contractVersion = contractVersion;
    next.instructions += '\n' + marker;
    next.references['references/online-workflow.md'] = next.instructions;
    next.references['references/prompt-writing.md'] += '\n' + marker;
    next.version = contentVersion(next); return next;
}
async function temporary(fn) {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'director-official-skill-'));
    try { await fn(directory); } finally {
        assert.equal(path.dirname(directory), os.tmpdir()); assert.match(path.basename(directory), /^director-official-skill-/);
        await fs.rm(directory, { recursive: true, force: true });
    }
}

test('MCP reads the packaged skill after restart and preserves custom skills and user files', () => temporary(async directory => {
    const store = createSkillStore({ directory, builtin });
    await fs.writeFile(path.join(directory, 'private-project.director'), 'untouched');
    await store.install(skillPackage([{ path: 'SKILL.md', bytes: Buffer.from('---\nname: custom\ndescription: custom rules\n---\ncustom-body') }]), 'local');
    const custom = (await store.list()).find(entry => !entry.builtin);
    await store.enable(custom.id, false);
    await store.enable('builtin', false);
    const restarted = createSkillStore({ directory, builtin });
    assert.deepEqual(await restarted.list(true), []);
    await restarted.enable('builtin', true);
    assert.equal((await restarted.tool({})).instructions, builtin.instructions);
    assert.deepEqual((await restarted.list()).find(entry => !entry.builtin), { ...custom, enabled: false });
    assert.match((await restarted.read({ id: custom.id }, true)).instructions, /custom-body/);
    assert.equal(await fs.readFile(path.join(directory, 'private-project.director'), 'utf8'), 'untouched');
}));

test('the build rejects a corrupt package before publishing the local skill', () => {
    assert.deepEqual(validateOfficialSkill(builtin), builtin);
    const next = edition(future(1));
    assert.deepEqual(validateOfficialSkill(next), next);
    next.references['references/camera.md'] += 'changed after hashing';
    assert.throws(() => validateOfficialSkill(next), /校验/);
    assert.throws(() => validateOfficialSkill({ ...builtin, contractVersion: 'invalid' }), /格式/);
});

test('old or damaged profile copies cannot replace the packaged instructions', () => temporary(async directory => {
    const skills = path.join(directory, 'skills');
    await fs.mkdir(skills);
    for (const cached of ['{broken', JSON.stringify(edition(future(1)))]) {
        await fs.writeFile(path.join(skills, 'official.json'), cached);
        const store = createSkillStore({ directory, builtin });
        assert.equal((await store.read()).version, builtin.version);
        assert.equal((await store.tool({ knownVersion: builtin.version })).unchanged, true);
        assert.equal(await fs.readFile(path.join(skills, 'official.json'), 'utf8'), cached);
    }
}));

test('concurrent built-in list and read operations work offline without a request', t => temporary(async directory => {
    const network = t.mock.method(globalThis, 'fetch', () => { throw Error('unexpected network request'); });
    const store = createSkillStore({ directory, builtin });
    const [entries, main, reference, directing] = await Promise.all([
        store.list(), store.read(), store.tool({ path: 'references/camera.md' }), store.tool({ path: 'references/director-craft.md' }),
    ]);
    assert.equal(entries.find(entry => entry.builtin).version, main.version);
    assert.equal(main.instructions, builtin.instructions);
    assert.equal(reference.instructions, builtin.references['references/camera.md']);
    assert.equal(directing.instructions, builtin.references['references/director-craft.md']);
    assert.match(directing.instructions, /导演身份与视听摄影/);
    assert.equal(network.mock.callCount(), 0);
}));
