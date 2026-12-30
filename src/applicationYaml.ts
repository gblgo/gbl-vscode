import * as path from 'path';
import * as vscode from 'vscode';

type Field = { description: string; values?: string[] };
const catalog: Record<string, Record<string, Field>> = require('../resources/application-settings.json');
const filename = /^application(?:-[\w-]+)?\.ya?ml$/;
const keyLine = /^( *)(- +)?([\w-]+) *:(.*)$/;

// Read incomplete block mappings directly. Never load a document, resolve a
// YAML tag or expand environment variables to produce a suggestion.
export function applicationItems(document: vscode.TextDocument, position: vscode.Position) {
    if (!filename.test(path.basename(document.fileName))) { return []; }
    const line = document.lineAt(position.line).text;
    const before = line.slice(0, position.character);
    const after = line.slice(position.character);
    const editing = /^( *)(- +)?(?:([\w-]+) *: +)?([\w-]*)$/.exec(before);
    if (!editing) { return []; }
    const [, spaces, dash, key, prefix] = editing;
    const indent = spaces.length + (dash?.length ?? 0);
    const parents: string[] = [];
    const used = new Set<string>();

    // Walk siblings in both directions, stopping at list item boundaries.
    let level = spaces.length;
    let siblings = !dash;
    for (let row = position.line - 1; row >= 0; row--) {
        const text = document.lineAt(row).text;
        if (/^ *(#|$)/.test(text)) { continue; }
        if (/^(---|\.\.\.)/.test(text)) { break; }
        const match = keyLine.exec(text);
        if (!match) {
            if (text.search(/\S/) < level) { return []; }
            continue;
        }
        const depth = match[1].length + (match[2]?.length ?? 0);
        if (siblings && depth === indent) { used.add(match[3]); }
        if (match[2] && depth === indent) { siblings = false; }
        if (depth < level) {
            if (!/^ *(#|$)/.test(match[4])) { return []; }
            parents.unshift(match[3]);
            siblings = false;
            level = match[1].length;
        }
    }
    if (level !== 0) { return []; }
    // A user-defined datasource name occupies exactly one mapping level.
    // Existing Cloud Alibaba projects keep their field completions and original detail path.
    const parent = parents.join('.');
    const section = parent === 'gbl.cloud.rocketmq' ? 'gbl.mq.rocketmq' : parent.replace(/^gbl\.datasource\.sources\.[\w-]+$/, 'gbl.datasource.sources.*');
    const fields = Object.hasOwnProperty.call(catalog, section) ? catalog[section] : undefined;
    if (!fields) { return []; }
    for (let row = position.line + 1; row < document.lineCount; row++) {
        const text = document.lineAt(row).text;
        if (/^ *(#|$)/.test(text)) { continue; }
        if (text.search(/\S/) < indent || /^(---|\.\.\.)/.test(text)) { break; }
        const match = keyLine.exec(text);
        if (match && match[1].length === indent) { used.add(match[3]); }
    }
    const suffix = /^[\w-]*/.exec(after)![0];
    const rest = after.slice(suffix.length).trimStart();
    if (rest && !rest.startsWith('#') && (key || !rest.startsWith(':'))) { return []; }
    const range = new vscode.Range(position.translate(0, -prefix.length), position.translate(0, suffix.length));
    const choices = key ? fields[key]?.values ?? [] : Object.keys(fields).filter(name => !used.has(name));
    return choices.filter(name => name.startsWith(prefix)).map(name => {
        const field = fields[key || name];
        const full = [...parents, key || name].join('.');
        const group = Object.hasOwnProperty.call(catalog, full);
        const item = new vscode.CompletionItem(name, key ? vscode.CompletionItemKind.EnumMember : vscode.CompletionItemKind.Property);
        item.detail = full;
        item.documentation = field.description;
        item.range = range;
        item.insertText = name + (key || rest.startsWith(':') ? '' : group ? ':' : ': ');
        if (!key && !rest.startsWith(':') && field.values) {
            item.command = { command: 'editor.action.triggerSuggest', title: 'Show allowed values' };
        }
        return item;
    });
}
