const assert = require('node:assert/strict');
const { test } = require('node:test');
const path = require('node:path');
const { applications, gblConfigurations, launchName, nativeConfiguration, owningProject, plainConfigurations } =
    require('../out/launchers');
const { framework } = require('../out/go');
const pkg = require('../package.json');

const root = path.resolve('demo');
const folder = { name: 'Shop', uri: { fsPath: root } };
const main = { Name: 'main', Dir: root, Deps: ['fmt', framework] };

test('only a main package using the framework gets GBL actions', () => {
    const plain = { ...main, Deps: ['fmt'] };
    assert.deepEqual(applications(folder, root, [], [plain, { ...main, Name: 'library' }]), []);
    const commands = applications(folder, root, [], [plain, { ...main, Dir: path.join(root, 'cmd', 'api') }]);
    assert.equal(commands.length, 1);
    assert.equal(owningProject(commands, path.join(root, 'main.go')), undefined);
    assert.equal(launchName(commands[0], 'Build'), 'gbl Build Shop (cmd/api)');
    assert.equal(gblConfigurations(commands[0], true)[0].program, '${workspaceFolder}/cmd/api');
});

test('plain Go launchers and saved configurations do not request the CLI', () => {
    const entries = plainConfigurations(folder, root);
    assert.deepEqual(entries.map(c => c.name), ['Go Run Shop', 'Go Debug Shop', 'Go Test Shop']);
    for (const entry of entries) {
        assert.equal(entry.type, 'go');
        assert.ok(!entry.__gbl && !entry.env && !entry.buildFlags);
    }
    const user = { ...entries[0], env: { GOFLAGS: '-race' }, args: ['one'] };
    assert.deepEqual(nativeConfiguration({ ...user, __gbl: true, __gblProgram: root }), user);
});

test('run, debug and test use the same project label as tasks and the test explorer', () => {
    const [app] = applications(folder, root, [], [main]);
    const entries = gblConfigurations(app);
    assert.deepEqual(entries.map(c => c.name), ['gbl Run Shop', 'gbl Debug Shop', 'gbl Test Shop']);
    assert.equal(entries[0].noDebug, true);
    assert.equal(entries[1].noDebug, undefined);
    assert.equal(entries[2].mode, 'test');
    assert.equal(entries[2].name, launchName(app, 'Test', root));
    assert.ok(entries.every(c => c.__gbl && c.program === root));
    assert.ok(pkg.contributes.menus['editor/title/run'].some(item =>
        item.command === 'gbl.test' && item.when.includes('gbl:isGblProject')));
});
