// Context-aware auto completion:
//  - keywords & snippets (top-level vs statement context)
//  - scope symbols (locals, params, globals, functions, structs)
//  - struct fields and methods after `.`
//  - builtin types in type positions and after `new`

import * as vscode from 'vscode';
import {
  Analysis, FnInfo, fnModelAt, ResolvedSymbol, resolveSymbol, StructInfo, structOfType,
  VarInfo, visibleLocals,
} from './analyzer';
import { CrowPos } from './ast';
import { BUILTIN_FUNCTIONS, PRIMITIVE_DOCS } from './builtins';
import { buildFnSignature } from './hover';
import { KEYWORD, Token } from './lexer';
import { importedModuleAnalysis } from './importedModules';
import { DocState } from './store';
import { typeToString } from './types';
import { containsPos } from './analyzer';

const TOP_LEVEL_KEYWORDS: readonly string[] = [
  KEYWORD.IMPORT, KEYWORD.INCLUDE, KEYWORD.PUB, KEYWORD.STRUCT,
  KEYWORD.UNION, KEYWORD.FN, KEYWORD.VAR, KEYWORD.CONST,
];
const STATEMENT_KEYWORDS: readonly string[] = [
  KEYWORD.LET, KEYWORD.CONST, KEYWORD.IF, KEYWORD.ELSE, KEYWORD.SWITCH,
  KEYWORD.CASE, KEYWORD.DEFAULT, KEYWORD.FOR, KEYWORD.WHILE, KEYWORD.DO,
  KEYWORD.CONTINUE, KEYWORD.BREAK, KEYWORD.RETURN, KEYWORD.NEW, KEYWORD.SIZEOF,
  KEYWORD.TRUE, KEYWORD.FALSE, KEYWORD.NULL,
];
const TOP_LEVEL_SNIPPET_LABELS: readonly string[] = [
  KEYWORD.FN, `${KEYWORD.PUB} ${KEYWORD.FN}`, KEYWORD.STRUCT,
  `${KEYWORD.PUB} ${KEYWORD.STRUCT}`, KEYWORD.UNION, KEYWORD.INCLUDE,
  KEYWORD.IMPORT, KEYWORD.VAR,
];
const BLOCK_LEVEL_SNIPPET_EXCLUSIONS: readonly string[] = [
  KEYWORD.INCLUDE, KEYWORD.IMPORT, KEYWORD.VAR,
];

const SNIPPET_ITEMS: vscode.CompletionItem[] = [
  snippet(KEYWORD.FN, `${KEYWORD.FN} \${1:name}(\${2:a: ${KEYWORD.I32}}): \${3:${KEYWORD.VOID}} {\n\t$0\n}`, 'Function template'),
  snippet(
    `${KEYWORD.PUB} ${KEYWORD.FN}`,
    `${KEYWORD.PUB} ${KEYWORD.FN} \${1:name}(\${2:a: ${KEYWORD.I32}}): \${3:${KEYWORD.VOID}} {\n\t$0\n}`,
    'Public function template',
  ),
  snippet(KEYWORD.STRUCT, `${KEYWORD.STRUCT} \${1:Name} {\n\t\${2:field}: \${3:${KEYWORD.I32}};\n}`, 'Struct template'),
  snippet(
    `${KEYWORD.PUB} ${KEYWORD.STRUCT}`,
    `${KEYWORD.PUB} ${KEYWORD.STRUCT} \${1:Name} {\n\t${KEYWORD.PUB} \${2:field}: \${3:${KEYWORD.I32}};\n}`,
    'Public struct template',
  ),
  snippet(KEYWORD.UNION, `${KEYWORD.UNION} \${1:Name} {\n\t\${2:field}: \${3:${KEYWORD.I32}};\n}`, 'Union template'),
  snippet(KEYWORD.IF, `${KEYWORD.IF} (\${1:cond}) {\n\t$0\n}`, 'if statement'),
  snippet('ifelse', `${KEYWORD.IF} (\${1:cond}) {\n\t$0\n} ${KEYWORD.ELSE} {\n\t\n}`, 'if / else statement'),
  snippet(KEYWORD.FOR, `${KEYWORD.FOR} (\${1:${KEYWORD.LET} i: ${KEYWORD.I32} = 0}; \${2:i < n}; \${3:i += 1}) {\n\t$0\n}`, 'for loop'),
  snippet(KEYWORD.WHILE, `${KEYWORD.WHILE} (\${1:cond}) {\n\t$0\n}`, 'while loop'),
  snippet('dowhile', `${KEYWORD.DO} {\n\t$0\n} ${KEYWORD.WHILE} (\${1:cond});`, 'do-while loop'),
  snippet(
    KEYWORD.SWITCH,
    `${KEYWORD.SWITCH} (\${1:value}) {\n\t${KEYWORD.CASE} \${2:x}:\n\t\t$0\n\t${KEYWORD.DEFAULT}:\n\t\t\n}`,
    'switch statement',
  ),
  snippet(
    KEYWORD.INCLUDE,
    `${KEYWORD.INCLUDE} "\${1:header.h}" {\n\t${KEYWORD.FN} \${2:name}(\${3:param: ${KEYWORD.I32}}): \${4:${KEYWORD.I32}};\n}`,
    'C include block',
  ),
  snippet(KEYWORD.IMPORT, `${KEYWORD.IMPORT} "\${1:module}" ${KEYWORD.AS} \${2:m};`, 'Module import'),
  snippet(KEYWORD.VAR, `${KEYWORD.VAR} \${1:name}: \${2:${KEYWORD.I32}} = \${3:0};`, 'Variable declaration'),
];

function snippet(label: string, body: string, detail: string): vscode.CompletionItem {
  const item = new vscode.CompletionItem(label, vscode.CompletionItemKind.Snippet);
  item.insertText = new vscode.SnippetString(body);
  item.detail = detail;
  item.sortText = `0_${label}`;
  return item;
}

const PRIMITIVE_COMPLETIONS: vscode.CompletionItem[] = Object.keys(PRIMITIVE_DOCS).map((name) => {
  const item = new vscode.CompletionItem(name, vscode.CompletionItemKind.Keyword);
  item.detail = `builtin type`;
  item.documentation = new vscode.MarkdownString(PRIMITIVE_DOCS[name].summary);
  item.kind = vscode.CompletionItemKind.TypeParameter;
  item.sortText = `1_${name}`;
  return item;
});

function fnCompletion(fn: FnInfo): vscode.CompletionItem {
  const item = new vscode.CompletionItem(fn.name, vscode.CompletionItemKind.Function);
  item.detail = buildFnSignature(fn);
  const params = fn.params.map((p, i) => `\${${i + 1}:${p.name}}`).join(', ');
  item.insertText = new vscode.SnippetString(`${fn.name}(${params})`);
  if (fn.doc.length > 0) {
    item.documentation = new vscode.MarkdownString(fn.doc.join('\n\n'));
  }
  item.sortText = `1_${fn.name}`;
  return item;
}

function varCompletion(v: VarInfo, useSnippetParams: boolean): vscode.CompletionItem {
  const item = new vscode.CompletionItem(v.name, vscode.CompletionItemKind.Variable);
  item.detail = `${v.kind} ${v.name}: ${typeToString(v.type)}`;
  if (v.doc.length > 0) {
    item.documentation = new vscode.MarkdownString(v.doc.join('\n\n'));
  }
  item.sortText = `1_${v.name}`;
  void useSnippetParams;
  return item;
}

function structCompletion(s: StructInfo): vscode.CompletionItem {
  const item = new vscode.CompletionItem(
    s.name,
    s.isUnion ? vscode.CompletionItemKind.Enum : vscode.CompletionItemKind.Struct,
  );
  item.detail = `${s.isUnion ? 'union' : 'struct'} ${s.name}${s.generics.length ? `<${s.generics.join(', ')}>` : ''}`;
  if (s.doc.length > 0) {
    item.documentation = new vscode.MarkdownString(s.doc.join('\n\n'));
  }
  item.sortText = `1_${s.name}`;
  return item;
}

/** Is the cursor inside a string literal? */
function insideString(tokens: Token[], idx: number, line: number, column: number): boolean {
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    if (t.type === 'eof') break;
    if (
      t.type === 'str' &&
      (line > t.start.line || (line === t.start.line && column >= t.start.column)) &&
      (line < t.end.line || (line === t.end.line && column <= t.end.column))
    ) {
      return i !== idx; // the token itself may be partially typed
    }
  }
  return false;
}

function prevSignificantToken(tokens: Token[], idx: number): Token | undefined {
  return idx > 0 ? tokens[idx - 1] : undefined;
}

function tokenIndexAt(tokens: Token[], line: number, column: number): number {
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    if (t.type === 'eof') break; // fall through to the between-tokens fallback
    if (
      (line > t.start.line || (line === t.start.line && column >= t.start.column)) &&
      (line < t.end.line || (line === t.end.line && column < t.end.column))
    ) {
      return i;
    }
  }
  // between tokens: use the last token starting before the position
  let best = -1;
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    if (t.type === 'eof') break;
    if (t.start.line < line || (t.start.line === line && t.start.column <= column)) best = i;
    else break;
  }
  return best;
}

export function completionsAt(
  state: DocState,
  document: vscode.TextDocument,
  position: vscode.Position,
  documentPath?: string,
  compilerRoot?: string,
): vscode.CompletionItem[] {
  const analysis = state.analysis;
  const line = position.line;
  const column = position.character;
  const pos: CrowPos = { line, column };
  const tokens = analysis.tokens;
  const idx = tokenIndexAt(tokens, line, column);
  if (idx < 0) return [];

  if (insideString(tokens, idx, line, column)) return [];

  const token = tokens[idx];
  const prev = prevSignificantToken(tokens, idx);
  const model = fnModelAt(analysis, pos);
  const items: vscode.CompletionItem[] = [];

  // -- member access after `.` ---------------------------------------------
  if (token.type === 'sym' && token.value === '.') {
    return memberCompletions(analysis, tokens, idx, pos, model, documentPath, compilerRoot);
  }
  // typing `a.f<cursor>` — token is an idn right after a dot
  if (token.type === 'idn' && prevSignificantToken(tokens, idx)?.value === '.') {
    const memberItems = memberCompletions(analysis, tokens, idx - 1, pos, model, documentPath, compilerRoot);
    const prefixLength = Math.max(0, Math.min(token.value.length, column - token.start.column));
    const prefix = token.value.slice(0, prefixLength);
    return memberItems.filter((item) => item.label.toString().startsWith(prefix));
  }
  // cursor sits right after the dot (e.g. `p.|;` at a token boundary)
  if (prev && prev.type === 'sym' && prev.value === '.') {
    return memberCompletions(analysis, tokens, idx - 1, pos, model, documentPath, compilerRoot);
  }

  const literalItems = structLiteralFieldCompletions(
    analysis,
    tokens,
    pos,
    documentPath,
    compilerRoot,
  );
  if (literalItems !== undefined) return literalItems;

  // -- type position: after `:` `*` `<` `[` or `new` ------------------------
  // The context token is the token the cursor stands after.
  const contextToken =
    token.end.line < line || (token.end.line === line && token.end.column <= column)
      ? token
      : prev;
  if (contextToken) {
    if (
      (contextToken.type === 'sym' && (contextToken.value === ':' || contextToken.value === '*' || contextToken.value === '<' || contextToken.value === '[')) ||
      (contextToken.type === 'key' && (
        contextToken.value === KEYWORD.NEW ||
        contextToken.value === KEYWORD.CASE ||
        contextToken.value === KEYWORD.AS
      ))
    ) {
      if (contextToken.value !== ':' || !inTernaryOrBranchContext(tokens, idx)) {
        return typeCompletions(analysis, model !== undefined && insideFunctionBody(analysis, pos));
      }
    }
    if (contextToken.type === 'sym' && contextToken.value === ',' && isGenericArgumentList(tokens, idx)) {
      return typeCompletions(analysis, false);
    }
  }

  // -- general context -------------------------------------------------------
  const isTopLevel = model === undefined || !insideFunctionBody(analysis, pos);

  for (const s of SNIPPET_ITEMS) {
    if (isTopLevel) {
      if (TOP_LEVEL_SNIPPET_LABELS.includes(s.label.toString())) {
        items.push(s);
      }
    } else {
      if (!BLOCK_LEVEL_SNIPPET_EXCLUSIONS.includes(s.label.toString())) {
        items.push(s);
      }
    }
  }

  const keywords = isTopLevel ? TOP_LEVEL_KEYWORDS : STATEMENT_KEYWORDS;
  for (const kw of keywords) {
    const item = new vscode.CompletionItem(kw, vscode.CompletionItemKind.Keyword);
    item.sortText = `0_${kw}`;
    items.push(item);
  }

  // builtin types are always valid (type annotations inside declarations)
  items.push(...PRIMITIVE_COMPLETIONS.map((p) => cloneItem(p)));

  // scope symbols
  if (model) {
    for (const local of visibleLocals(model, pos)) {
      items.push(varCompletion(local, false));
    }
    for (const [, fn] of analysis.fnModels) {
      if (!fn.fn.isMethod) items.push(fnCompletion(fn.fn));
    }
  } else {
    for (const [, fn] of analysis.functions) {
      items.push(fnCompletion(fn));
    }
    for (const [, g] of analysis.globals) {
      items.push(varCompletion(g, false));
    }
  }
  for (const [name, builtin] of Object.entries(BUILTIN_FUNCTIONS)) {
    if (analysis.functions.has(name)) continue;
    if (analysis.globals.has(name)) continue;
    if (model && visibleLocals(model, pos).some((local) => local.name === name)) continue;
    const item = new vscode.CompletionItem(name, vscode.CompletionItemKind.Function);
    item.detail = `fn ${name}(${builtin.params.map((param) => `${param.name}: ${param.type}`).join(', ')}): ${builtin.returnType}`;
    item.documentation = new vscode.MarkdownString(builtin.summary);
    item.insertText = new vscode.SnippetString(
      `${name}(${builtin.params.map((param, index) => `\${${index + 1}:${param.name}}`).join(', ')})`,
    );
    item.sortText = `1_${name}`;
    items.push(item);
  }
  for (const [, s] of analysis.structs) items.push(structCompletion(s));
  for (const [, u] of analysis.unions) items.push(structCompletion(u));

  return items;
}

function structLiteralFieldCompletions(
  analysis: Analysis,
  tokens: Token[],
  pos: CrowPos,
  documentPath?: string,
  compilerRoot?: string,
): vscode.CompletionItem[] | undefined {
  const openIndex = openStructLiteralBrace(tokens, pos);
  if (openIndex === undefined) return undefined;

  const typePath = structLiteralTypePath(tokens, openIndex);
  if (!typePath) return undefined;

  let owner = analysis;
  let structName = typePath[typePath.length - 1];
  if (typePath.length > 1) {
    const imported = importedModuleAnalysis(
      analysis,
      typePath[0],
      documentPath,
      compilerRoot,
    );
    if (!imported) return undefined;
    owner = imported;
  }
  const struct = owner.structs.get(structName) ?? owner.unions.get(structName);
  if (!struct || (owner !== analysis && !struct.isPublic)) return undefined;

  const fieldPosition = literalFieldPosition(tokens, openIndex, pos);
  if (!fieldPosition) return undefined;

  return struct.fields
    .filter((field) => !fieldPosition.used.has(field.name) && field.name.startsWith(fieldPosition.prefix))
    .map((field) => {
      const item = new vscode.CompletionItem(field.name, vscode.CompletionItemKind.Field);
      item.detail = `${field.isPublic ? 'public' : 'private'} field: ${struct.name}.${field.name}: ${typeToString(field.type)}`;
      item.sortText = `1_${field.name}`;
      return item;
    });
}

function openStructLiteralBrace(tokens: Token[], pos: CrowPos): number | undefined {
  const braces: number[] = [];
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
    if (token.type === 'eof' || !tokenEndsBeforeOrAt(token, pos)) break;
    if (token.type !== 'sym') continue;
    if (token.value === '{') braces.push(i);
    else if (token.value === '}') braces.pop();
  }
  const openIndex = braces[braces.length - 1];
  if (openIndex === undefined) return undefined;
  return structLiteralTypePath(tokens, openIndex) ? openIndex : undefined;
}

function tokenEndsBeforeOrAt(token: Token, pos: CrowPos): boolean {
  return token.end.line < pos.line ||
    (token.end.line === pos.line && token.end.column <= pos.column);
}

function structLiteralTypePath(tokens: Token[], openIndex: number): string[] | undefined {
  let i = openIndex - 1;
  if (tokens[i]?.value === '>') {
    let depth = 1;
    i -= 1;
    while (i >= 0 && depth > 0) {
      if (tokens[i].value === '>') depth += 1;
      else if (tokens[i].value === '<') depth -= 1;
      i -= 1;
    }
    if (depth !== 0) return undefined;
  }

  if (tokens[i]?.type !== 'idn') return undefined;
  const path = [tokens[i].value];
  i -= 1;
  while (i >= 1 && tokens[i].value === '.' && tokens[i - 1].type === 'idn') {
    path.unshift(tokens[i - 1].value);
    i -= 2;
  }
  return path;
}

function literalFieldPosition(
  tokens: Token[],
  openIndex: number,
  pos: CrowPos,
): { prefix: string; used: Set<string> } | undefined {
  const used = new Set<string>();
  let segment: Token[] = [];
  let parenDepth = 0;
  let bracketDepth = 0;
  let braceDepth = 0;

  for (let i = openIndex + 1; i < tokens.length; i++) {
    const token = tokens[i];
    if (token.type === 'eof' || !tokenStartsBefore(token, pos)) break;

    if (
      token.type === 'sym' &&
      token.value === ',' &&
      parenDepth === 0 &&
      bracketDepth === 0 &&
      braceDepth === 0
    ) {
      recordInitializedField(segment, used);
      segment = [];
      continue;
    }

    segment.push(token);
    if (token.type !== 'sym') continue;
    if (token.value === '(') parenDepth += 1;
    else if (token.value === ')' && parenDepth > 0) parenDepth -= 1;
    else if (token.value === '[') bracketDepth += 1;
    else if (token.value === ']' && bracketDepth > 0) bracketDepth -= 1;
    else if (token.value === '{') braceDepth += 1;
    else if (token.value === '}' && braceDepth > 0) braceDepth -= 1;
  }

  if (segment.length === 0) return { prefix: '', used };
  if (segment.length !== 1 || segment[0].type !== 'idn') return undefined;

  const name = segment[0];
  const prefixLength = name.start.line === pos.line
    ? Math.max(0, Math.min(name.value.length, pos.column - name.start.column))
    : name.value.length;
  return { prefix: name.value.slice(0, prefixLength), used };
}

function tokenStartsBefore(token: Token, pos: CrowPos): boolean {
  return token.start.line < pos.line ||
    (token.start.line === pos.line && token.start.column < pos.column);
}

function recordInitializedField(segment: Token[], used: Set<string>): void {
  if (segment[0]?.type === 'idn' && segment[1]?.value === '=') {
    used.add(segment[0].value);
  }
}

function cloneItem(item: vscode.CompletionItem): vscode.CompletionItem {
  const copy = new vscode.CompletionItem(item.label, item.kind);
  copy.detail = item.detail;
  copy.documentation = item.documentation;
  copy.insertText = item.insertText;
  copy.sortText = item.sortText;
  return copy;
}

function insideFunctionBody(analysis: Analysis, pos: CrowPos): boolean {
  const model = fnModelAt(analysis, pos);
  if (!model) return false;
  const fn = model.fn.node;
  return containsPos(fn.start, fn.end, pos);
}

function inTernaryOrBranchContext(_tokens: Token[], _idx: number): boolean {
  // Conservative: `:` rarely opens a type position directly after case labels.
  return false;
}

function isGenericArgumentList(tokens: Token[], idx: number): boolean {
  // `<Type,` — look back for a `<` before any `(` or `;`
  for (let i = idx - 1; i >= 0 && i > idx - 32; i--) {
    const t = tokens[i];
    if (t.type !== 'sym') continue;
    if (t.value === '<') return true;
    if (t.value === '(' || t.value === ';' || t.value === '{') return false;
  }
  return false;
}

function typeCompletions(analysis: Analysis, _inFunction: boolean): vscode.CompletionItem[] {
  const items: vscode.CompletionItem[] = [];
  for (const p of PRIMITIVE_COMPLETIONS) items.push(cloneItem(p));
  for (const [, s] of analysis.structs) items.push(structCompletion(s));
  for (const [, u] of analysis.unions) items.push(structCompletion(u));
  const constItem = new vscode.CompletionItem(KEYWORD.CONST, vscode.CompletionItemKind.Keyword);
  items.push(constItem);
  return items;
}

function memberCompletions(
  analysis: Analysis,
  tokens: Token[],
  dotIdx: number,
  pos: CrowPos,
  model: ReturnType<typeof fnModelAt>,
  documentPath?: string,
  compilerRoot?: string,
): vscode.CompletionItem[] {
  // Collect the chain before the dot: idn (. idn)*
  const segments: string[] = [];
  let i = dotIdx - 1;
  let expectIdent = true;
  while (i >= 0) {
    const t = tokens[i];
    if (expectIdent && t.type === 'idn') {
      segments.unshift(t.value);
      expectIdent = false;
      i -= 1;
      continue;
    }
    if (!expectIdent && t.type === 'sym' && t.value === '.') {
      expectIdent = true;
      i -= 1;
      continue;
    }
    break;
  }
  if (segments.length === 0) return [];

  if (segments[0] === 'self' && model?.fn.owner) {
    const selfStruct =
      analysis.structs.get(model.fn.owner) ?? analysis.unions.get(model.fn.owner);
    if (selfStruct) {
      return memberItemsOf(
        analysis,
        { kind: 'struct', info: selfStruct },
        segments.slice(1),
        segments.length === 1 && !selfStruct.isUnion ? model.fn.owner : undefined,
      );
    }
  }

  const root = resolveSymbol(analysis, segments[0], model, pos);
  if (root) return memberItemsOf(analysis, root, segments.slice(1));

  const moduleAnalysis = importedModuleAnalysis(
    analysis,
    segments[0],
    documentPath,
    compilerRoot,
  );
  if (!moduleAnalysis) return [];
  if (segments.length === 1) {
    const items: vscode.CompletionItem[] = [];
    for (const fn of moduleAnalysis.functions.values()) {
      if (fn.isPublic) items.push(fnCompletion(fn));
    }
    for (const variable of moduleAnalysis.globals.values()) {
      if (variable.isPublic) items.push(varCompletion(variable, false));
    }
    for (const struct of moduleAnalysis.structs.values()) {
      if (struct.isPublic) items.push(structCompletion(struct));
    }
    for (const union of moduleAnalysis.unions.values()) {
      if (union.isPublic) items.push(structCompletion(union));
    }
    return items;
  }

  const importedRoot = resolveSymbol(moduleAnalysis, segments[1], undefined, pos);
  return importedRoot
    ? memberItemsOf(moduleAnalysis, importedRoot, segments.slice(2))
    : [];
}

function memberItemsOf(
  analysis: Analysis,
  root: ResolvedSymbol,
  remaining: string[],
  privateOwner?: string,
): vscode.CompletionItem[] {
  let struct: StructInfo | undefined;
  if (root.kind === 'var') {
    struct = structOfType(analysis, root.info.type);
  } else if (root.kind === 'struct') {
    struct = root.info;
  }
  if (!struct) return [];

  for (const [index, seg] of remaining.entries()) {
    const field = struct.fields.find((f) => f.name === seg);
    if (field) {
      if (!field.isPublic && !(index === 0 && privateOwner === struct.name)) {
        return [];
      }
      struct = structOfType(analysis, field.type);
    } else {
      return [];
    }
    if (!struct) return [];
  }

  const items: vscode.CompletionItem[] = [];
  const allowPrivate = remaining.length === 0 && privateOwner === struct.name;
  for (const field of struct.fields) {
    if (!field.isPublic && !allowPrivate) continue;
    const item = new vscode.CompletionItem(field.name, vscode.CompletionItemKind.Field);
    item.detail = `${struct.name}.${field.name}: ${typeToString(field.type)}`;
    item.sortText = `1_${field.name}`;
    items.push(item);
  }
  for (const method of struct.methods) {
    if (!method.isPublic && !allowPrivate) continue;
    const item = new vscode.CompletionItem(method.name, vscode.CompletionItemKind.Method);
    item.detail = buildFnSignature(method);
    const params = method.params.map((p, j) => `\${${j + 1}:${p.name}}`).join(', ');
    item.insertText = new vscode.SnippetString(`${method.name}(${params})`);
    item.sortText = `1_${method.name}`;
    items.push(item);
  }
  return items;
}

