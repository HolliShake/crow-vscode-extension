// Hover provider: renders Markdown documentation built from the parsed AST
// (signatures, types, struct fields, doc comments) plus built-in docs for
// primitive types and keywords.

import * as vscode from 'vscode';
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  Analysis, FnInfo, analyze, containsPos, fnModelAt, resolveSymbol, StructInfo, VarInfo,
} from './analyzer';
import { CrowPos, ImportDecl, TypeNode } from './ast';
import { KEYWORD_DOCS, PRIMITIVE_DOCS } from './builtins';
import { parseCrow } from './parser';
import { DocState } from './store';
import { CrowType, typeToString } from './types';
import { Token } from './lexer';

const importedModuleCache = new Map<string, { modifiedAt: number; analysis: Analysis }>();

export function buildFnSignature(fn: FnInfo): string {
  const parts: string[] = [];
  if (fn.isPublic) parts.push('pub ');
  parts.push('fn ');
  parts.push(fn.owner ? `${fn.owner}.${fn.name}` : fn.name);
  parts.push('(');
  parts.push(
    fn.params.map((p) => `${p.name}: ${typeToString(p.type)}`).join(', '),
  );
  if (fn.variadic) {
    parts.push(fn.params.length > 0 ? ', ...' : '...');
  }
  parts.push(')');
  parts.push(`: ${typeToString(fn.ret)}`);
  return parts.join('');
}

export function buildVarSignature(v: VarInfo): string {
  const value = v.valueText ? ` = ${v.valueText}` : '';
  return `${v.kind} ${v.name}: ${typeToString(v.type)}${value}`;
}

export function buildStructSignature(s: StructInfo): string {
  const pub = s.isPublic ? 'pub ' : '';
  const generics = s.generics.length > 0 ? `<${s.generics.join(', ')}>` : '';
  return `${pub}${s.isUnion ? 'union' : 'struct'} ${s.name}${generics}`;
}

function docsMarkdown(doc: string[]): string {
  if (doc.length === 0) return '';
  return `\n\n---\n\n${doc.join('\n')}`;
}

function fnMarkdown(fn: FnInfo): vscode.MarkdownString {
  const md = new vscode.MarkdownString();
  md.appendMarkdown('```crow\n');
  md.appendMarkdown(buildFnSignature(fn));
  md.appendMarkdown('\n```\n');
  md.appendMarkdown(docsMarkdown(fn.doc));
  if (fn.params.length > 0 || fn.variadic) {
    md.appendMarkdown('\n\n**Parameters**\n');
    for (const p of fn.params) {
      md.appendMarkdown(`\n- \`${p.name}\` \`${typeToString(p.type)}\``);
    }
    if (fn.variadic) md.appendMarkdown('\n- `...` variadic (C prototype)');
  }
  md.appendMarkdown(`\n\n**Returns** \`${typeToString(fn.ret)}\``);
  if (fn.isMethod && fn.owner) {
    md.appendMarkdown(`\n\n*Method of \`${fn.owner}\`.*`);
  }
  return md;
}

function structMarkdown(s: StructInfo): vscode.MarkdownString {
  const md = new vscode.MarkdownString();
  md.appendMarkdown('```crow\n');
  md.appendMarkdown(buildStructSignature(s));
  md.appendMarkdown('\n```\n');
  md.appendMarkdown(docsMarkdown(s.doc));
  if (s.fields.length > 0) {
    md.appendMarkdown(`\n\n**Fields**\n`);
    for (const f of s.fields) {
      const pub = f.isPublic ? 'pub ' : '';
      md.appendMarkdown(`\n- \`${pub}${f.name}\` \`${typeToString(f.type)}\``);
    }
  }
  if (s.methods.length > 0) {
    md.appendMarkdown(`\n\n**Methods**\n`);
    for (const m of s.methods) {
      md.appendMarkdown(`\n- \`${buildFnSignature(m)}\``);
    }
  }
  return md;
}

function varMarkdown(v: VarInfo): vscode.MarkdownString {
  const md = new vscode.MarkdownString();
  md.appendMarkdown('```crow\n');
  md.appendMarkdown(buildVarSignature(v));
  md.appendMarkdown('\n```\n');
  md.appendMarkdown(docsMarkdown(v.doc));
  return md;
}

function primitiveMarkdown(name: string): vscode.MarkdownString {
  const doc = PRIMITIVE_DOCS[name];
  const md = new vscode.MarkdownString();
  md.appendMarkdown('```crow\n');
  md.appendMarkdown(name);
  md.appendMarkdown('\n```\n\n');
  md.appendMarkdown(doc ? doc.summary : `Built-in type \`${name}\`.`);
  return md;
}

function keywordMarkdown(word: string): vscode.MarkdownString | undefined {
  const doc = KEYWORD_DOCS[word];
  if (!doc) return undefined;
  const md = new vscode.MarkdownString();
  md.appendMarkdown('```crow\n');
  md.appendMarkdown(doc.signature);
  md.appendMarkdown('\n```\n\n');
  md.appendMarkdown(doc.summary);
  return md;
}

function typeMarkdown(node: TypeNode): vscode.MarkdownString | undefined {
  switch (node.kind) {
    case 'primitive':
      return primitiveMarkdown(node.name);
    default:
      return undefined;
  }
}

/** Token whose range contains the position. */
function tokenAt(tokens: Token[], line: number, column: number): number {
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    if (t.type === 'eof') break;
    if (
      (line > t.start.line || (line === t.start.line && column >= t.start.column)) &&
      (line < t.end.line || (line === t.end.line && column < t.end.column))
    ) {
      return i;
    }
  }
  return -1;
}

/** Collect a `a.b.c` identifier chain ending at (or containing) the position. */
function identChainBefore(tokens: Token[], atIndex: number): string[] {
  const segments: string[] = [];
  let i = atIndex;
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
  return segments;
}

export function hoverAt(
  state: DocState,
  pos: CrowPos,
  documentPath?: string,
  compilerRoot?: string,
): vscode.Hover | undefined {
  const analysis: Analysis = state.analysis;
  const idx = tokenAt(analysis.tokens, pos.line, pos.column);
  if (idx < 0) return undefined;
  const token = analysis.tokens[idx];

  let segments: string[] = [];
  if (token.type === 'idn') {
    segments = identChainBefore(analysis.tokens, idx);
  } else if (token.type === 'key') {
    const prim = PRIMITIVE_DOCS[token.value];
    if (prim) return new vscode.Hover(primitiveMarkdown(token.value), toRange(pos));
    const kw = keywordMarkdown(token.value);
    if (kw) return new vscode.Hover(kw, toRange(pos));
    return undefined;
  } else if (
    token.type === 'sym' &&
    (token.value === '(' || token.value === ')')
  ) {
    // hovering the call parens shows the callee docs
    let j = idx - 1;
    while (j >= 0 && analysis.tokens[j].type === 'idn') {
      segments = identChainBefore(analysis.tokens, j);
      break;
    }
  }
  if (segments.length === 0) return undefined;

  const model = fnModelAt(analysis, pos);

  // multi-segment: resolve root, then walk fields/methods
  if (segments.length >= 2) {
    const importedFn = resolveImportedFunction(
      analysis,
      segments,
      documentPath,
      compilerRoot,
    );
    if (importedFn) return new vscode.Hover(fnMarkdown(importedFn), toRange(pos));

    const resolved = resolveSymbol(analysis, segments[0], model, pos);
    if (resolved && resolved.kind === 'var') {
      let struct = structOfVar(analysis, resolved.info);
      let failed = false;
      for (let i = 1; i < segments.length - 1 && struct; i++) {
        const field = struct.fields.find((f) => f.name === segments[i]);
        if (field) {
          struct = structOfName(analysis, typeRootName(field.type));
        } else {
          failed = true;
        }
      }
      if (struct && !failed) {
        const last = segments[segments.length - 1];
        const field = struct.fields.find((f) => f.name === last);
        if (field) {
          const md = new vscode.MarkdownString();
          md.appendMarkdown('```crow\n');
          md.appendMarkdown(`${last}: ${typeToString(field.type)}  // ${struct.name}.${last}`);
          md.appendMarkdown('\n```\n');
          md.appendMarkdown(`Field of \`${struct.name}\`.`);
          return new vscode.Hover(md, toRange(pos));
        }
        const method = struct.methods.find((m) => m.name === last);
        if (method) return new vscode.Hover(fnMarkdown(method), toRange(pos));
      }
      return undefined;
    }
    if (resolved && resolved.kind === 'struct') {
      const method = resolved.info.methods.find((m) => m.name === segments[segments.length - 1]);
      if (method) return new vscode.Hover(fnMarkdown(method), toRange(pos));
    }
    return undefined;
  }

  const resolved = resolveSymbol(analysis, segments[0], model, pos);
  if (!resolved) return undefined;
  switch (resolved.kind) {
    case 'var':
      return new vscode.Hover(varMarkdown(resolved.info), toRange(pos));
    case 'fn':
      return new vscode.Hover(fnMarkdown(resolved.info), toRange(pos));
    case 'struct':
      return new vscode.Hover(structMarkdown(resolved.info), toRange(pos));
    case 'primitive':
      return new vscode.Hover(primitiveMarkdown(resolved.name), toRange(pos));
  }
}

function resolveImportedFunction(
  analysis: Analysis,
  segments: string[],
  documentPath?: string,
  compilerRoot?: string,
): FnInfo | undefined {
  if (!documentPath || !compilerRoot || segments.length !== 2) return undefined;

  const importDecl = analysis.program.decls.find(
    (decl): decl is ImportDecl =>
      'decl' in decl &&
      decl.decl === 'import' &&
      (decl.alias?.value ?? defaultModuleAlias(decodeString(decl.module.value))) === segments[0],
  );
  if (!importDecl) return undefined;

  const spec = decodeString(importDecl.module.value);
  const modulePath = resolveModulePath(spec, documentPath, compilerRoot);
  if (!fs.existsSync(modulePath)) return undefined;

  const modifiedAt = fs.statSync(modulePath).mtimeMs;
  let moduleAnalysis = importedModuleCache.get(modulePath)?.analysis;
  if (importedModuleCache.get(modulePath)?.modifiedAt !== modifiedAt) {
    const parsed = parseCrow(fs.readFileSync(modulePath, 'utf8'));
    moduleAnalysis = analyze(
      parsed.program,
      parsed.diagnostics,
      parsed.comments,
      parsed.tokens,
      analysis.settings,
      200,
    );
    importedModuleCache.set(modulePath, { modifiedAt, analysis: moduleAnalysis });
  }

  const fn = moduleAnalysis?.functions.get(segments[1]);
  return fn?.isPublic ? fn : undefined;
}

function decodeString(value: string): string {
  return value.replace(/\\(u.{4}|U.{8}|.)/g, (_match, escaped: string) => {
    if (escaped[0] === 'u' || escaped[0] === 'U') {
      return String.fromCodePoint(parseInt(escaped.slice(1), 16));
    }
    return ({
      n: '\n',
      t: '\t',
      r: '\r',
      v: '\v',
      f: '\f',
      '0': '\0',
      '\\': '\\',
      "'": "'",
      '"': '"',
    } as Record<string, string>)[escaped] ?? escaped;
  });
}

function defaultModuleAlias(spec: string): string {
  return spec.split(/[/:]/).pop() ?? spec;
}

function resolveModulePath(spec: string, documentPath: string, compilerRoot: string): string {
  let resolved: string;
  if (spec.includes(':')) {
    const [prefix, remainder] = spec.split(':', 2);
    const prefixParts = prefix.replace(/\./g, '/').split('/').filter(Boolean);
    const remainderParts = remainder.split('/').filter(Boolean);
    resolved = path.join(compilerRoot, ...prefixParts, ...remainderParts);
  } else {
    resolved = path.resolve(path.dirname(documentPath), spec);
  }
  return path.extname(resolved).toLowerCase() === '.rv' ? resolved : `${resolved}.rv`;
}

function toRange(pos: CrowPos): vscode.Range {
  return new vscode.Range(pos.line, pos.column, pos.line + 1, 0);
}

function typeRootName(type: CrowType): string | undefined {
  if (type.category === 'named' || type.category === 'generic') return type.name;
  if ((type.category === 'pointer' || type.category === 'array') && type.inner) {
    return typeRootName(type.inner);
  }
  return undefined;
}

function structOfName(analysis: Analysis, name: string | undefined): StructInfo | undefined {
  if (name === undefined) return undefined;
  return analysis.structs.get(name) ?? analysis.unions.get(name);
}

function structOfVar(analysis: Analysis, v: VarInfo): StructInfo | undefined {
  if (v.type.category === 'named' || v.type.category === 'generic') {
    return structOfName(analysis, v.type.name);
  }
  return undefined;
}

export function createHoverProvider(getState: (doc: vscode.TextDocument) => DocState) {
  return {
    provideHover(document: vscode.TextDocument, position: vscode.Position): vscode.Hover | undefined {
      const state = getState(document);
      return hoverAt(state, { line: position.line, column: position.character }, document.uri.fsPath);
    },
  };
}
