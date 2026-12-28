// Keep this catalog aligned with cmd/gbl/annotations.go. A missing argument
// means the directive is inserted bare, without a synthetic route path.
const routes = ['Get', 'Post', 'Put', 'Patch', 'Delete', 'Head', 'Options'];
const interfaces = ['Client', 'Mapper'];
const functions = ['BeforeRequest', 'Consumer', 'Async', 'Worker', 'Transactional', 'GlobalTransactional',
    'Operation', 'Description', 'Tag', 'Param', 'Response', 'Hidden'];
const sql: Record<string, string> = {
    Select: 'SELECT * FROM users WHERE id = @id',
    Insert: 'INSERT INTO users (name) VALUES (@name)',
    Update: 'UPDATE users SET name = @name WHERE id = @id',
    Delete: 'DELETE FROM users WHERE id = @id'
};
const details: Record<string, string> = {
    Group: 'Package route prefix', Scan: 'Additional route files',
    Client: 'HTTP client interface', BeforeRequest: 'Outgoing HTTP request hook',
    Consumer: 'RocketMQ topic handler', Async: 'Task submission function',
    Worker: 'Worker loop', Mapper: 'SQL mapper interface',
    Transactional: 'Local database transaction', GlobalTransactional: 'Seata global transaction',
    Operation: 'Operation summary', Description: 'Operation description', Tag: 'Swagger group',
    Param: 'Parameter description and optional example', Response: 'HTTP status and description',
    Hidden: 'Omit this operation from the API document'
};
const argumentsByName: Record<string, string> = {
    Scan: 'controller', Group: '/path', Client: 'user-service', Consumer: 'Orders',
    Operation: 'Summary', Description: 'Description', Tag: 'Users'
};
const snippets: Record<string, string> = {
    Param: 'Param("${1:id}", "${2:Description}")',
    Response: 'Response(${1:200}, "${2:Success}")'
};
export const directivePattern = new RegExp('^//[ \\t]*(@(?:' +
    [...new Set([...routes, ...Object.keys(details), ...Object.keys(sql)])].join('|') + '))\\b');
export const goCommentsAndLiterals = /\/\/[^\n]*|\/\*[\s\S]*?(?:\*\/|$)|"(?:\\[\s\S]|[^"\\])*(?:"|$)|'(?:\\[\s\S]|[^'\\])*(?:'|$)|`[^`]*(?:`|$)/g;

export function suggestions(before: string, next: string) {
    // Keep only the interface marker. Braces in SQL, Go strings or comments
    // must not change which @Delete is offered.
    const code = before.replace(goCommentsAndLiterals, token =>
        /^\/\/\s*(@(?:Mapper|Client))\b/.exec(token)?.[1] ?? ' ');
    const kind = /@(Mapper|Client)\s+type\s+\S+\s+interface\s*\{[^{}]*$/.exec(code)?.[1];
    const mapper = kind === 'Mapper';
    const names = mapper ? Object.keys(sql) : kind === 'Client' ? routes
        : /^package\b/.test(next) ? ['Group'] : /^func\s+main\s*\(/.test(next) ? ['Scan']
        : /^type\s+\S+\s+interface\b/.test(next) ? interfaces
        : /^func\b/.test(next) ? [...routes, ...functions] : [...routes, ...functions, ...interfaces];
    return names.map(name => ({
        name,
        snippet: snippets[name],
        detail: mapper ? 'SQL ' + name.toUpperCase() : details[name] ?? name.toUpperCase() + ' route',
        value: mapper ? sql[name] : routes.includes(name) ? '/path' : argumentsByName[name]
    }));
}
