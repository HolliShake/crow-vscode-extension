// Document symbols: outline for functions, structs (with fields & methods),
// unions and variables.

import * as vscode from 'vscode';
import { containsPos } from './analyzer';
import { Param, Program, Stmt, TopDecl, TypeNode } from './ast';
import { DocState } from './store';
import { typeFromNode, typeToString } from './types';
import { buildFnSignature } from './hover';

export function documentSymbols(state: DocState): vscode.DocumentSymbol[] {
  return declSymbols(state.analysis.program);
}

function declSymbols(program: Program): vscode.DocumentSymbol[] {
  const symbols: vscode.DocumentSymbol[] = [];
  for (const decl of program.decls) {
    symbols.push(...topDeclSymbols(decl));
  }
  return symbols;
}

function toRange(start: { line: number; column: number }, end: { line: number; column: number }): vscode.Range {
  return new vscode.Range(start.line, start.column, end.line, end.column);
}

function topDeclSymbols(decl: TopDecl): vscode.DocumentSymbol[] {
  if (!('decl' in decl)) return []; // stray block-level statement at top level
  switch (decl.decl) {
    case 'fn': {
      const symbol = new vscode.DocumentSymbol(
        decl.name.value,
        buildFnSignatureText(decl.isPublic, decl.name.value, decl.params, decl.ret, false),
        decl.isPublic ? vscode.SymbolKind.Function : vscode.SymbolKind.Method,
        toRange(decl.start, decl.end),
        toRange(decl.name.start, decl.name.end),
      );
      symbol.children = [
        ...paramSymbols(decl.params),
        ...stmtSymbols(decl.body),
      ];
      return [symbol];
    }
    case 'fn-proto': {
      const symbol = new vscode.DocumentSymbol(
        decl.name.value,
        buildFnSignatureText(decl.isPublic, decl.name.value, decl.params, decl.ret, decl.variadic),
        vscode.SymbolKind.Function,
        toRange(decl.start, decl.end),
        toRange(decl.name.start, decl.name.end),
      );
      return [symbol];
    }
    case 'struct': {
      const symbol = new vscode.DocumentSymbol(
        decl.name.value,
        `struct ${decl.name.value}${decl.generics.length ? `<${decl.generics.join(', ')}>` : ''}`,
        vscode.SymbolKind.Struct,
        toRange(decl.start, decl.end),
        toRange(decl.name.start, decl.name.end),
      );
      symbol.children = decl.members.map((member) => {
        if (member.decl === 'field') {
          return new vscode.DocumentSymbol(
            member.name.value,
            `${member.isPublic ? 'pub ' : ''}${member.name.value}: ${typeToString(typeFromNode(member.type))}`,
            vscode.SymbolKind.Property,
            toRange(member.start, member.end),
            toRange(member.name.start, member.name.end),
          );
        }
        const m = new vscode.DocumentSymbol(
          member.name.value,
          buildFnSignatureText(member.isPublic, `${decl.name.value}.${member.name.value}`, member.params, member.ret, false),
          vscode.SymbolKind.Method,
          toRange(member.start, member.end),
          toRange(member.name.start, member.name.end),
        );
        m.children = [...paramSymbols(member.params), ...stmtSymbols(member.body)];
        return m;
      });
      return [symbol];
    }
    case 'union': {
      const symbol = new vscode.DocumentSymbol(
        decl.name.value,
        `union ${decl.name.value}`,
        vscode.SymbolKind.Enum,
        toRange(decl.start, decl.end),
        toRange(decl.name.start, decl.name.end),
      );
      symbol.children = decl.fields.map((field) =>
        new vscode.DocumentSymbol(
          field.name.value,
          `${field.isPublic ? 'pub ' : ''}${field.name.value}: ${typeToString(typeFromNode(field.type))}`,
          vscode.SymbolKind.Property,
          toRange(field.start, field.end),
          toRange(field.name.start, field.name.end),
        ),
      );
      return [symbol];
    }
    case 'var': {
      return decl.inits.map((init) =>
        new vscode.DocumentSymbol(
          init.name.value,
          `${decl.varKind} ${init.name.value}: ${typeToString(typeFromNode(init.type))}`,
          vscode.SymbolKind.Variable,
          toRange(init.start, init.end),
          toRange(init.name.start, init.name.end),
        ),
      );
    }
    case 'import':
      return [
        new vscode.DocumentSymbol(
          decl.alias ? decl.alias.value : decl.module.value,
          `import "${decl.module.value}"${decl.alias ? ` as ${decl.alias.value}` : ''}`,
          vscode.SymbolKind.Module,
          toRange(decl.start, decl.end),
          toRange(decl.module.start, decl.module.end),
        ),
      ];
    case 'include':
      return [
        new vscode.DocumentSymbol(
          decl.file.value,
          `include "${decl.file.value}"`,
          vscode.SymbolKind.Package,
          toRange(decl.start, decl.end),
          toRange(decl.file.start, decl.file.end),
        ),
      ];
  }
}

function paramSymbols(params: Param[]): vscode.DocumentSymbol[] {
  return params.map((p) =>
    new vscode.DocumentSymbol(
      p.name.value,
      `${p.name.value}: ${typeToString(typeFromNode(p.type))}`,
      vscode.SymbolKind.Variable,
      toRange(p.start, p.end),
      toRange(p.name.start, p.name.end),
    ),
  );
}

function stmtSymbols(stmts: Stmt[]): vscode.DocumentSymbol[] {
  const symbols: vscode.DocumentSymbol[] = [];
  for (const stmt of stmts) {
    if (!('stmt' in stmt)) {
      // local variable declaration
      for (const init of stmt.inits) {
        symbols.push(
          new vscode.DocumentSymbol(
            init.name.value,
            `${stmt.varKind} ${init.name.value}: ${typeToString(typeFromNode(init.type))}`,
            vscode.SymbolKind.Variable,
            toRange(init.start, init.end),
            toRange(init.name.start, init.name.end),
          ),
        );
      }
      continue;
    }
    if (stmt.stmt === 'block') {
      symbols.push(...stmtSymbols(stmt.stmts));
    } else if (stmt.stmt === 'if') {
      symbols.push(...stmtSymbols([stmt.then]));
      if (stmt.else) symbols.push(...stmtSymbols([stmt.else]));
    } else if (stmt.stmt === 'for') {
      symbols.push(...stmtSymbols([stmt.body]));
    } else if (stmt.stmt === 'while') {
      symbols.push(...stmtSymbols([stmt.body]));
    }
  }
  return symbols;
}

function buildFnSignatureText(
  isPublic: boolean,
  name: string,
  params: Param[],
  ret: TypeNode,
  variadic: boolean,
): string {
  const pub = isPublic ? 'pub ' : '';
  const ps = params.map((p) => `${p.name.value}: ${typeToString(typeFromNode(p.type))}`).join(', ');
  const variadicText = variadic ? (ps.length > 0 ? ', ...' : '...') : '';
  return `${pub}fn ${name}(${ps}${variadicText}): ${typeToString(typeFromNode(ret))}`;
}

void containsPos;
