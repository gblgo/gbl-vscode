const assert = require('node:assert/strict');
const { test } = require('node:test');
const { directivePattern, suggestions } = require('../out/annotations');

test('client and mapper snippets can share a package', () => {
    const snippets = require('../snippets/gbl.json');
    assert.equal(snippets['GBL Client'].body.at(-1), 'var users UserClient$0');
    assert.equal(snippets['GBL Mapper'].body.at(-1), 'var userMapper $1$0');
});

test('completion follows the next declaration and uses bare directives', () => {
    const names = next => suggestions('', next).map(x => x.name);
    assert.deepEqual(names('func main()'), ['Scan']);
    assert.deepEqual(names('package shop'), ['Group']);
    assert.deepEqual(names('type API interface {'), ['Client', 'Mapper']);
    const fn = suggestions('', 'func handle()');
    for (const name of ['Transactional', 'GlobalTransactional', 'BeforeRequest', 'Worker', 'Async']) {
        const item = fn.find(x => x.name === name);
        assert.ok(item);
        assert.equal(item.value, undefined);
    }
    assert.equal(fn.find(x => x.name === 'Consumer').value, 'Orders');
});

test('mapper SQL and HTTP methods have distinct arguments and highlighting', () => {
    const mapper = suggestions('// @Mapper\ntype Store interface {\n// @Select("SELECT \'}\'")\nUsers() []User\n', 'Remove(id int)');
    assert.deepEqual(mapper.map(x => x.name), ['Select', 'Insert', 'Update', 'Delete']);
    assert.match(mapper[3].value, /^DELETE FROM/);
    const client = suggestions('// @Client("users")\ntype Users interface {\n', 'Remove(id int)');
    assert.equal(client.find(x => x.name === 'Delete').value, '/path');
    assert.ok(!client.some(x => x.name === 'Select'));
    for (const item of [...mapper, ...suggestions('', '')]) {
        assert.equal(directivePattern.exec('// @' + item.name)[1], '@' + item.name);
    }
    assert.equal(directivePattern.exec('// @ClientExtra'), null);
});
