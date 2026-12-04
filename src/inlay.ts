// Inlay hints = the inline suggestions and type hints:
//  - parameter-name hints at call sites (`add(a: 1, b: 2)` style labels)
//  - literal type hints in variable initializers when the literal type
//    differs from the declared type (`var x: f64 = 10` shows `: i32` on 10)

import * as vscode from 'vscode';
import { Analysis, containsPos, FnInfo, fnModelAt } from './analyzer';
import { CrowPos, Expr, Program, Stmt, TopDecl, TypeNode, VarDecl } from './ast';
import { DocState } from './store';
import { CrowType, typeToString } from './types';

export function computeInlayHints(
  state: DocState,
  range: vscode.Range,
): vscode.InlayHint[] {
  const analysis = state.analysis;
  const settings = analysis.settings as { inlineSuggestions?: boolean; inlineTypeHints?: boolean };
  const hints: vscode.InlayHint[] = [];
  const model = fnModelAt(analysis, { line: range.start.line, column: range.start.character });

  walkDecls(analysis.program);

  function walkDecls(program: Program): void {
    for (const decl of program.decls) walkTopDecl(decl);
  }

  function walkTopDecl(decl: TopDecl): void {
    if (!('decl' in decl)) return;
    if (decl.decl === 'fn') {
      walkStmtList(decl.body);
    } else if (decl.decl === 'struct') {
      for (const member of decl.members) {
        if (member.decl === 'fn') walkStmtList(member.body);
      }
    } else if (decl.decl === 'var') {
      walkVarDecl(decl);
    } else if (decl.decl === 'include') {
      for (const proto of decl.protos) {
        if (proto.decl === 'var') walkVarDecl(proto);
      }
    }
  }

  function walkVarDecl(decl: VarDecl): void {
    for (const init of decl.inits) {
      if (init.value) {
        walkExpr(init.value); // parameter-name hints inside initializer calls
        literalTypeHint(init.value, typeFromTypeNode(init.type));
      }
    }
  }

  function walkStmtList(stmts: Stmt[]): void {
    for (const stmt of stmts) walkStmt(stmt);
  }

  function walkStmt(stmt: Stmt): void {
    if (!('stmt' in stmt)) {
      walkVarDecl(stmt);
      return;
    }
    switch (stmt.stmt) {
      case 'block':
        walkStmtList(stmt.stmts);
        break;
      case 'if':
        walkExpr(stmt.cond);
        walkStmt(stmt.then);
        if (stmt.else) walkStmt(stmt.else);
        break;
      case 'switch':
        walkExpr(stmt.expr);
        for (const c of stmt.cases) {
          for (const e of c.exprs) walkExpr(e);
          walkStmtList(c.body);
        }
        if (stmt.defaultCase) walkStmtList(stmt.defaultCase);
        break;
      case 'for':
        if (stmt.init) {
          if ('stmt' in stmt.init) walkExpr(stmt.init.expr);
          else walkVarDecl(stmt.init);
        }
        if (stmt.cond) walkExpr(stmt.cond);
        if (stmt.mutation) walkExpr(stmt.mutation);
        walkStmt(stmt.body);
        break;
      case 'while':
        walkExpr(stmt.cond);
        walkStmt(stmt.body);
        break;
      case 'do-while':
        walkStmt(stmt.body);
        walkExpr(stmt.cond);
        break;
      case 'return':
        if (stmt.value) walkExpr(stmt.value);
        break;
      case 'expr':
        walkExpr(stmt.expr);
        break;
      default:
        break;
    }
  }

  function walkExpr(expr: Expr): void {
    switch (expr.expr) {
      case 'binary':
        walkExpr(expr.left);
        walkExpr(expr.right);
        break;
      case 'unary':
      case 'postfix':
        walkExpr(expr.operand);
        break;
      case 'paren':
        walkExpr(expr.inner);
        break;
      case 'ternary':
        walkExpr(expr.cond);
        walkExpr(expr.whenTrue);
        walkExpr(expr.whenFalse);
        break;
      case 'index':
        walkExpr(expr.obj);
        walkExpr(expr.index);
        break;
      case 'member':
        walkExpr(expr.obj);
        break;
      case 'array':
        for (const el of expr.elements) walkExpr(el);
        break;
      case 'field-init':
        walkExpr(expr.value);
        break;
      case 'cast':
        walkExpr(expr.operand);
        break;
      case 'call':
        walkExpr(expr.callee);
        callHints(expr.callee, expr.args, expr.start, expr.end);
        for (const arg of expr.args) walkExpr(arg);
        break;
      case 'struct-literal':
        for (const f of expr.fields) walkExpr(f.value);
        break;
      case 'new':
        for (const f of expr.literal.fields) walkExpr(f.value);
        break;
      default:
        break;
    }
  }

  function callHints(callee: Expr, args: Expr[], start: CrowPos, end: CrowPos): void {
    if (settings.inlineSuggestions === false) return;
    const fn = resolveCalleeFn(analysis, callee, model);
    if (!fn) return;
    // don't clutter: only label when every argument is "simple"
    const simple = args.every(
      (a) => a.expr === 'literal' || a.expr === 'ident' || a.expr === 'member',
    );
    if (!simple) return;
    for (let i = 0; i < args.length && i < fn.params.length; i++) {
      const arg = args[i];
      const paramName = fn.params[i].name;
      if (arg.expr === 'ident' && arg.name === paramName) continue;
      const pos = arg.start;
      const vsPos = new vscode.Position(pos.line, pos.column);
      if (!rangeContainsPos(range, vsPos)) continue;
      const hint = new vscode.InlayHint(vsPos, `${paramName}:`, vscode.InlayHintKind.Parameter);
      hint.tooltip = `Parameter '${paramName}' of '${fn.name}'`;
      hints.push(hint);
    }
    void end;
  }

  function literalTypeHint(value: Expr, declared: CrowType | undefined): void {
    if (settings.inlineTypeHints === false) return;
    if (value.expr !== 'literal') return;
    let literalType: CrowType | undefined;
    if (value.literalKind === 'int') literalType = { category: 'int', name: undefined };
    else if (value.literalKind === 'float') literalType = { category: 'float', name: undefined };
    else return;

    const label =
      literalType.category === 'int'
        ? analysis.settings.defaultIntType
        : analysis.settings.defaultFloatType;

    // Only show when the literal's natural type differs from the declared one,
    // which is when an implicit conversion is happening.
    if (declared && declared.category === literalType.category && declared.name === label) {
      return;
    }
    const vsPos = new vscode.Position(value.end.line, value.end.column);
    if (!rangeContainsPos(range, vsPos)) return;
    const hint = new vscode.InlayHint(vsPos, `: ${label}`, vscode.InlayHintKind.Type);
    hint.tooltip = `This ${literalType.category === 'int' ? 'integer' : 'float'} literal has type \`${label}\`; the compiler converts it to the declared type.`;
    hints.push(hint);
  }

  function typeFromTypeNode(node: TypeNode): CrowType | undefined {
    switch (node.kind) {
      case 'primitive':
        return { category: primitiveCategory(node.name), name: node.name };
      case 'named':
        return { category: 'named', name: node.path.join('.') };
      case 'pointer':
        return { category: 'pointer', depth: node.depth };
      case 'array':
        return { category: 'array' };
      case 'result':
        return typeFromTypeNode(node.inner);
    }
  }

  return hints;

  function primitiveCategory(name: string): CrowType['category'] {
    if (name.startsWith('i') || name.startsWith('u')) return 'int';
    if (name.startsWith('f')) return 'float';
    if (name === 'bool') return 'bool';
    if (name === 'str') return 'str';
    if (name === 'char') return 'char';
    if (name === 'void') return 'void';
    return 'unknown';
  }
}

function rangeContainsPos(range: vscode.Range, pos: vscode.Position): boolean {
  return range.contains(pos);
}

function resolveCalleeFn(
  analysis: Analysis,
  callee: Expr,
  model: ReturnType<typeof fnModelAt>,
): FnInfo | undefined {
  if (callee.expr === 'ident') {
    return analysis.functions.get(callee.name);
  }
  if (callee.expr === 'member') {
    const segments: string[] = [];
    let current: Expr = callee;
    while (current.expr === 'member') {
      segments.unshift(current.name.name);
      current = current.obj;
    }
    if (current.expr === 'ident') {
      segments.unshift(current.name);
      if (segments.length === 2) {
        const struct = analysis.structs.get(segments[0]);
        if (struct) return struct.methods.find((m) => m.name === segments[1]);
        if (model) {
          const param = model.params.get(segments[0]);
          if (param && (param.type.category === 'named' || param.type.category === 'generic')) {
            const struct2 = analysis.structs.get(param.type.name ?? '');
            if (struct2) return struct2.methods.find((m) => m.name === segments[1]);
          }
        }
      }
    }
  }
  return undefined;
}

export function createInlayHintsProvider(getState: (doc: vscode.TextDocument) => DocState) {
  return {
    provideInlayHints(
      document: vscode.TextDocument,
      range: vscode.Range,
    ): vscode.InlayHint[] {
      const state = getState(document);
      return computeInlayHints(state, range);
    },
  };
}

// silence unused import warnings for helpers kept for clarity
void containsPos;
void typeToString;
