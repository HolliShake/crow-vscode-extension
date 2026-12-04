// Semantic analysis for Crow source files.
// Builds a symbol table (functions, structs, unions, variables) with scope
// tracking, infers expression types, and emits diagnostics for datatype
// mismatches and argument count mismatches.

import {
  CrowComment, CrowDiagnostic, CrowPos, Expr, FieldInitExpr, FnDecl, FnProto, NameToken,
  Param, Program, Stmt, StructLiteralExpr, TopDecl, TypeNode, VarDecl,
} from './ast';
import { PRIMITIVE_TYPES, Token } from './lexer';
import {
  CrowType, INT_TYPES, UNKNOWN, canCast, checkAssignability, commonNumericType, intRange,
  integerLiteralType, isAsciiCharLiteral, parseIntLiteral, primitiveFromName, sameType,
  typeFromNode, typeToString,
} from './types';
import { BUILTIN_FUNCTIONS } from './builtins';

export interface ParamInfo {
  name: string;
  type: CrowType;
}

export interface FnInfo {
  name: string;
  params: ParamInfo[];
  ret: CrowType;
  variadic: boolean;
  isPublic: boolean;
  isMethod: boolean;
  owner?: string;
  doc: string[];
  node: FnDecl | FnProto;
  start: CrowPos;
  end: CrowPos;
}

export interface FieldInfo {
  name: string;
  type: CrowType;
  isPublic: boolean;
  start: CrowPos;
}

export interface StructInfo {
  name: string;
  isUnion: boolean;
  fields: FieldInfo[];
  methods: FnInfo[];
  generics: string[];
  isPublic: boolean;
  doc: string[];
  start: CrowPos;
  end: CrowPos;
}

export interface VarInfo {
  name: string;
  type: CrowType;
  kind: 'var' | 'let' | 'const' | 'param';
  isPublic: boolean;
  valueText?: string;
  doc: string[];
  start: CrowPos;
  end: CrowPos;
}

export interface Scope {
  start: CrowPos;
  end: CrowPos;
  vars: Map<string, VarInfo>;
}

export interface FnModel {
  fn: FnInfo;
  params: Map<string, VarInfo>;
  scopes: Scope[];
}

export interface Analysis {
  program: Program;
  diagnostics: CrowDiagnostic[];
  functions: Map<string, FnInfo>;
  structs: Map<string, StructInfo>;
  unions: Map<string, StructInfo>;
  globals: Map<string, VarInfo>;
  fnModels: Map<string, FnModel>;
  comments: CrowComment[];
  tokens: Token[];
  settings: AnalysisSettings;
}

export interface AnalysisSettings {
  inlineSuggestions?: boolean;
  inlineTypeHints?: boolean;
  argumentCountChecks?: boolean;
  datatypeMismatchChecks?: boolean;
}

// ---------------------------------------------------------------------------
// Doc comment extraction
// ---------------------------------------------------------------------------

/** Collect the `//` doc lines (or a block comment) directly above a line. */
export function collectDocs(comments: CrowComment[], declLine: number): string[] {
  const byLine = new Map<number, CrowComment[]>();
  for (const c of comments) {
    for (let l = c.startLine; l <= c.endLine; l++) {
      const list = byLine.get(l);
      if (list) list.push(c);
      else byLine.set(l, [c]);
    }
  }

  const lines: string[] = [];
  let cursor = declLine - 1;

  const block = byLine.get(cursor)?.find((c) => c.isBlock);
  if (block) {
    const inner = block.text.replace(/^\/\*/, '').replace(/\*\/$/, '');
    for (const line of inner.split('\n')) {
      lines.push(line.replace(/^\s*\*+\/?\s?/, '').trimEnd());
    }
    return lines.filter((l) => l.trim().length > 0);
  }

  while (cursor >= 0) {
    const lineComments = (byLine.get(cursor) ?? []).filter((c) => !c.isBlock);
    if (lineComments.length === 0) break;
    for (const c of lineComments) {
      let text = c.text.replace(/^\/\//, '');
      if (text.startsWith('/')) text = text.slice(1); // `///` doc marker
      lines.unshift(text.trimStart());
    }
    cursor -= 1;
  }
  return lines.filter((l) => l.trim().length > 0);
}

// ---------------------------------------------------------------------------
// Analysis
// ---------------------------------------------------------------------------

export function analyze(
  program: Program,
  syntaxDiagnostics: CrowDiagnostic[],
  comments: CrowComment[],
  tokens: Token[],
  settings: AnalysisSettings,
  maxDiagnostics: number,
): Analysis {
  const diagnostics: CrowDiagnostic[] = syntaxDiagnostics.slice();
  let budget = Math.max(0, maxDiagnostics - diagnostics.length);
  const reportedTypeErrors = new Set<string>();

  const analysis: Analysis = {
    program,
    diagnostics,
    functions: new Map(),
    structs: new Map([['Error', generatedErrorStruct()]]),
    unions: new Map(),
    globals: new Map(),
    fnModels: new Map(),
    comments,
    tokens,
    settings,
  };

  const report = (d: CrowDiagnostic): void => {
    if (budget > 0) {
      diagnostics.push(d);
      budget -= 1;
    }
  };

  const typeError = (message: string, start: CrowPos, end: CrowPos): void => {
    const key = `${start.line}:${start.column}:${end.line}:${end.column}:${message}`;
    if (reportedTypeErrors.has(key)) return;
    reportedTypeErrors.add(key);
    report({
      message,
      line: start.line,
      column: start.column,
      endLine: end.line,
      endColumn: end.column,
      severity: 'error',
      source: 'crow-check',
    });
  };

  // -- shared expression checking -------------------------------------------

  function walkExprChecks(expr: Expr, model: FnModel | undefined): void {
    switch (expr.expr) {
      case 'literal':
        if (expr.literalKind === 'int') inferExpr(expr, model, expr.start);
        break;
      case 'binary':
        walkExprChecks(expr.left, model);
        walkExprChecks(expr.right, model);
        break;
      case 'unary':
      case 'postfix':
        walkExprChecks(expr.operand, model);
        break;
      case 'paren':
        walkExprChecks(expr.inner, model);
        break;
      case 'ternary':
        walkExprChecks(expr.cond, model);
        walkExprChecks(expr.whenTrue, model);
        walkExprChecks(expr.whenFalse, model);
        break;
      case 'index':
        walkExprChecks(expr.obj, model);
        walkExprChecks(expr.index, model);
        break;
      case 'member':
        walkExprChecks(expr.obj, model);
        checkMemberAccess(expr, model);
        break;
      case 'array':
        for (const el of expr.elements) walkExprChecks(el, model);
        break;
      case 'field-init':
        walkExprChecks(expr.value, model);
        break;
      case 'sizeof':
        break;
      case 'cast':
        checkCastExpr(expr, model);
        break;
      case 'new':
        checkStructLiteralExpr(expr.literal, model);
        break;
      case 'struct-literal':
        checkStructLiteralExpr(expr, model);
        break;
      case 'call':
        walkExprChecks(expr.callee, model);
        checkCallExpr(expr, model);
        break;
      default:
        break;
    }
  }

  function checkCastExpr(cast: Extract<Expr, { expr: 'cast' }>, model: FnModel | undefined): void {
    walkExprChecks(cast.operand, model);
    if (settings.datatypeMismatchChecks === false) return;
    const source = inferExpr(cast.operand, model, cast.operand.start);
    const target = typeFromNode(cast.targetType);
    if (source.category === 'unknown' || target.category === 'unknown') return;
    if (!canCast(source, target)) {
      typeError(
        `invalid cast from '${typeToString(source)}' to '${typeToString(target)}'`,
        cast.start,
        cast.end,
      );
    }
  }

  function checkCallExpr(call: Extract<Expr, { expr: 'call' }>, model: FnModel | undefined): void {
    const fnInfo = resolveCallee(call.callee, model, call.start) ??
      resolveBuiltinCall(call.callee, model, call.start);
    for (const arg of call.args) walkExprChecks(arg, model);
    if (!fnInfo) return;

    if (settings.argumentCountChecks !== false && !fnInfo.variadic && call.args.length !== fnInfo.params.length) {
      typeError(
        `function '${fnInfo.name}' expects ${fnInfo.params.length} argument${fnInfo.params.length === 1 ? '' : 's'}, but ${call.args.length} ${call.args.length === 1 ? 'was' : 'were'} given`,
        call.start,
        call.end,
      );
    } else if (fnInfo.variadic && call.args.length < fnInfo.params.length) {
      typeError(
        `function '${fnInfo.name}' expects at least ${fnInfo.params.length} argument${fnInfo.params.length === 1 ? '' : 's'}, but ${call.args.length} ${call.args.length === 1 ? 'was' : 'were'} given`,
        call.start,
        call.end,
      );
    }

    if (settings.datatypeMismatchChecks !== false) {
      for (let i = 0; i < call.args.length && i < fnInfo.params.length; i++) {
        const arg = call.args[i];
        const argType = inferExpr(arg, model, arg.start);
        const err = checkAssignability(fnInfo.params[i].type, argType);
        if (err) {
          typeError(`argument ${i + 1} of '${fnInfo.name}': ${err}`, arg.start, arg.end);
        }
      }
    }
  }

  function resolveBuiltinCall(
    callee: Expr,
    model: FnModel | undefined,
    pos: CrowPos,
  ): Pick<FnInfo, 'name' | 'params' | 'ret' | 'variadic'> | undefined {
    if (callee.expr !== 'ident' || analysis.functions.has(callee.name)) return undefined;
    if (resolveVar(callee.name, model, pos)) return undefined;
    const builtin = BUILTIN_FUNCTIONS[callee.name as keyof typeof BUILTIN_FUNCTIONS];
    if (!builtin) return undefined;
    const toType = (name: string): CrowType =>
      name === 'Error' ? { category: 'named', name } : primitiveFromName(name);
    return {
      name: callee.name,
      params: builtin.params.map((param) => ({ name: param.name, type: toType(param.type) })),
      ret: toType(builtin.returnType),
      variadic: false,
    };
  }

  function checkStructLiteralExpr(
    literal: StructLiteralExpr,
    model: FnModel | undefined,
  ): void {
    const rootName = rootIdentName(literal.typeName);
    if (rootName === undefined) return;
    const structInfo = analysis.structs.get(rootName) ?? analysis.unions.get(rootName);
    if (!structInfo) return;
    const genericTypes = new Map<string, CrowType>();
    for (let index = 0; index < structInfo.generics.length; index++) {
      const argument = literal.typeArguments?.[index];
      if (argument) {
        genericTypes.set(structInfo.generics[index], typeFromNode(argument));
      }
    }
    if (structInfo.isUnion && literal.fields.length > 1) {
      const extraField = literal.fields[1];
      typeError(
        `union '${structInfo.name}' can only set one field`,
        extraField.name.start,
        extraField.name.end,
      );
    }
    for (const field of literal.fields) {
      const fieldInfo = structInfo.fields.find((item) => item.name === field.name.value);
      if (!fieldInfo) {
        typeError(
          `${structInfo.isUnion ? 'union' : 'struct'} '${structInfo.name}' has no field '${field.name.value}'`,
          field.name.start,
          field.name.end,
        );
      } else {
        const expected = specializeType(fieldInfo.type, genericTypes);
        const actual = inferExpr(field.value, model, field.value.start);
        const error = checkAssignability(expected, actual);
        if (error) {
          typeError(
            `field '${field.name.value}' of '${structInfo.name}': ${error}`,
            field.value.start,
            field.value.end,
          );
        }
      }
      walkExprChecks(field.value, model);
    }
  }

  function checkMemberAccess(
    expr: Extract<Expr, { expr: 'member' }>,
    model: FnModel | undefined,
  ): void {
    const owner = lookupStructOfType(inferExpr(expr.obj, model, expr.obj.start));
    if (!owner) return;

    const field = owner.fields.find((item) => item.name === expr.name.name);
    const method = owner.methods.find((item) => item.name === expr.name.name);
    const member = field ?? method;
    if (!member || member.isPublic) return;

    const selfAccess =
      !owner.isUnion &&
      model?.fn.isMethod === true &&
      model.fn.owner === owner.name &&
      isSelfReceiver(expr.obj);
    if (selfAccess) return;

    const kind = field ? 'field' : 'method';
    typeError(
      `private ${kind} '${expr.name.name}' is only accessible through 'self' inside a method of '${owner.name}'`,
      expr.name.start,
      expr.name.end,
    );
  }

  function isSelfReceiver(expr: Expr): boolean {
    if (expr.expr === 'paren') return isSelfReceiver(expr.inner);
    return expr.expr === 'ident' && expr.name === 'self';
  }

  function specializeType(type: CrowType, substitutions: Map<string, CrowType>): CrowType {
    if (type.category === 'named' && type.name && substitutions.has(type.name)) {
      return substitutions.get(type.name) ?? UNKNOWN;
    }
    return {
      ...type,
      inner: type.inner ? specializeType(type.inner, substitutions) : undefined,
      genericArgs: type.genericArgs?.map((argument) =>
        specializeType(argument, substitutions),
      ),
    };
  }

  function checkVarDecl(decl: VarDecl, model: FnModel | undefined, pos: CrowPos): void {
    for (const init of decl.inits) {
      if (init.value) {
        walkExprChecks(init.value, model);
        const declared = typeFromNode(init.type);
        const actual = inferExpr(init.value, model, pos);
        const err = checkAssignability(declared, actual);
        if (err) {
          typeError(err, init.value.start, init.value.end);
        }
      }
    }
  }

  // -- first pass: register global symbols ----------------------------------

  function registerTopDecl(decl: TopDecl): void {
    if (!('decl' in decl)) return; // stray block-level statement at top level
    switch (decl.decl) {
      case 'fn': {
        const info: FnInfo = {
          name: decl.name.value,
          params: decl.params.map((p) => ({ name: p.name.value, type: typeFromNode(p.type) })),
          ret: typeFromNode(decl.ret),
          variadic: false,
          isPublic: decl.isPublic,
          isMethod: false,
          doc: collectDocs(comments, decl.start.line),
          node: decl,
          start: decl.start,
          end: decl.end,
        };
        if (!analysis.functions.has(info.name)) analysis.functions.set(info.name, info);
        break;
      }
      case 'fn-proto': {
        const info: FnInfo = {
          name: decl.name.value,
          params: decl.params.map((p) => ({ name: p.name.value, type: typeFromNode(p.type) })),
          ret: typeFromNode(decl.ret),
          variadic: decl.variadic,
          isPublic: decl.isPublic,
          isMethod: false,
          doc: collectDocs(comments, decl.start.line),
          node: decl,
          start: decl.start,
          end: decl.end,
        };
        if (!analysis.functions.has(info.name)) analysis.functions.set(info.name, info);
        break;
      }
      case 'include': {
        for (const proto of decl.protos) {
          registerTopDecl(proto);
        }
        break;
      }
      case 'struct': {
        const info: StructInfo = {
          name: decl.name.value,
          isUnion: false,
          fields: [],
          methods: [],
          generics: decl.generics,
          isPublic: decl.isPublic,
          doc: collectDocs(comments, decl.start.line),
          start: decl.start,
          end: decl.end,
        };
        for (const member of decl.members) {
          if (member.decl === 'field') {
            info.fields.push({
              name: member.name.value,
              type: typeFromNode(member.type),
              isPublic: member.isPublic,
              start: member.start,
            });
          } else {
            const ret = typeFromNode(member.ret);
            if (member.name.value === 'construct' && member.isPublic) {
              typeError(
                "'construct' method cannot be public",
                member.start,
                member.end,
              );
            } else if (
              (member.name.value === 'construct' || member.name.value === 'free') &&
              (member.params.length > 0 || ret.category !== 'void')
            ) {
              typeError(
                `'${member.name.value}' method must take no parameters and return void`,
                member.start,
                member.end,
              );
            }
            info.methods.push({
              name: member.name.value,
              params: member.params.map((p) => ({ name: p.name.value, type: typeFromNode(p.type) })),
              ret,
              variadic: false,
              isPublic: member.isPublic,
              isMethod: true,
              owner: decl.name.value,
              doc: collectDocs(comments, member.start.line),
              node: member,
              start: member.start,
              end: member.end,
            });
          }
        }
        if (!info.methods.some((method) => method.name === 'free')) {
          info.methods.push(generatedMethod(info.name, 'free', primitiveFromName('void')));
        }
        if (!analysis.structs.has(info.name)) analysis.structs.set(info.name, info);
        break;
      }
      case 'union': {
        const info: StructInfo = {
          name: decl.name.value,
          isUnion: true,
          fields: decl.fields.map((f) => ({
            name: f.name.value,
            type: typeFromNode(f.type),
            isPublic: f.isPublic,
            start: f.start,
          })),
          methods: [],
          generics: [],
          isPublic: decl.isPublic,
          doc: collectDocs(comments, decl.start.line),
          start: decl.start,
          end: decl.end,
        };
        info.methods.push(generatedMethod(info.name, 'free', primitiveFromName('void')));
        if (!analysis.unions.has(info.name)) analysis.unions.set(info.name, info);
        break;
      }
      case 'var': {
        for (const init of decl.inits) {
          if (!analysis.globals.has(init.name.value)) {
            analysis.globals.set(init.name.value, {
              name: init.name.value,
              type: typeFromNode(init.type),
              kind: decl.varKind,
              isPublic: decl.isPublic,
              doc: collectDocs(comments, init.start.line),
              start: init.start,
              end: init.end,
            });
          }
        }
        break;
      }
    }
  }

  // -- function body scope tracking ------------------------------------------

  function analyzeFnBody(fn: FnDecl, owner: string | undefined): void {
    const key = owner ? `${owner}.${fn.name.value}` : fn.name.value;
    const fnInfo: FnInfo = {
      name: fn.name.value,
      params: fn.params.map((p) => ({ name: p.name.value, type: typeFromNode(p.type) })),
      ret: typeFromNode(fn.ret),
      variadic: false,
      isPublic: fn.isPublic,
      isMethod: owner !== undefined,
      owner,
      doc: collectDocs(comments, fn.start.line),
      node: fn,
      start: fn.start,
      end: fn.end,
    };

    const model: FnModel = {
      fn: fnInfo,
      params: new Map(),
      scopes: [],
    };
    for (const p of fn.params) {
      model.params.set(p.name.value, {
        name: p.name.value,
        type: typeFromNode(p.type),
        kind: 'param',
        isPublic: false,
        doc: collectDocs(comments, p.start.line),
        start: p.start,
        end: p.end,
      });
    }
    analysis.fnModels.set(key, model);

    const scopeStack: Scope[] = [];
    const pushScope = (start: CrowPos, end: CrowPos): Scope => {
      const scope: Scope = { start, end, vars: new Map() };
      model.scopes.push(scope);
      scopeStack.push(scope);
      return scope;
    };
    const popScope = (): void => {
      scopeStack.pop();
    };

    const addVarScope = (decl: VarDecl): void => {
      if (scopeStack.length === 0) pushScope(decl.start, decl.end);
      const scope = scopeStack[scopeStack.length - 1];
      for (const init of decl.inits) {
        scope.vars.set(init.name.value, {
          name: init.name.value,
          type: typeFromNode(init.type),
          kind: decl.varKind,
          isPublic: false,
          doc: [],
          start: init.start,
          end: init.end,
        });
      }
    };

    function walkStmt(stmt: Stmt): void {
      if (!('stmt' in stmt)) {
        addVarScope(stmt);
        return;
      }
      switch (stmt.stmt) {
        case 'block':
          pushScope(stmt.start, stmt.end);
          for (const s of stmt.stmts) walkStmt(s);
          popScope();
          break;
        case 'if':
          pushScope(stmt.start, stmt.end);
          walkStmt(stmt.then);
          if (stmt.else) walkStmt(stmt.else);
          popScope();
          break;
        case 'switch':
          pushScope(stmt.start, stmt.end);
          for (const c of stmt.cases) {
            pushScope(c.start, c.end);
            for (const s of c.body) walkStmt(s);
            popScope();
          }
          if (stmt.defaultCase) {
            pushScope(stmt.start, stmt.end);
            for (const s of stmt.defaultCase) walkStmt(s);
            popScope();
          }
          popScope();
          break;
        case 'for':
          pushScope(stmt.start, stmt.end);
          if (stmt.init && !('stmt' in stmt.init)) addVarScope(stmt.init);
          walkStmt(stmt.body);
          popScope();
          break;
        case 'while':
        case 'do-while':
          walkStmt(stmt.body);
          break;
        default:
          break;
      }
    }

    pushScope(fn.start, fn.end);
    for (const stmt of fn.body) walkStmt(stmt);
    popScope();

    // semantic checks over the body
    checkBody(fn.body, fnInfo, model);
  }

  function checkBody(body: Stmt[], fnInfo: FnInfo, model: FnModel): void {
    function walkStmt(stmt: Stmt): void {
      if (!('stmt' in stmt)) {
        checkVarDecl(stmt, model, stmt.start);
        return;
      }
      switch (stmt.stmt) {
        case 'block':
          for (const s of stmt.stmts) walkStmt(s);
          break;
        case 'if':
          walkExprChecks(stmt.cond, model);
          walkStmt(stmt.then);
          if (stmt.else) walkStmt(stmt.else);
          break;
        case 'switch':
          walkExprChecks(stmt.expr, model);
          for (const c of stmt.cases) {
            for (const e of c.exprs) walkExprChecks(e, model);
            for (const s of c.body) walkStmt(s);
          }
          if (stmt.defaultCase) {
            for (const s of stmt.defaultCase) walkStmt(s);
          }
          break;
        case 'for':
          if (stmt.init) {
            if ('stmt' in stmt.init) walkExprChecks(stmt.init.expr, model);
            else checkVarDecl(stmt.init, model, stmt.init.start);
          }
          if (stmt.cond) walkExprChecks(stmt.cond, model);
          if (stmt.mutation) walkExprChecks(stmt.mutation, model);
          walkStmt(stmt.body);
          break;
        case 'while':
          walkExprChecks(stmt.cond, model);
          walkStmt(stmt.body);
          break;
        case 'do-while':
          walkStmt(stmt.body);
          walkExprChecks(stmt.cond, model);
          break;
        case 'return':
          if (stmt.value) {
            walkExprChecks(stmt.value, model);
            const actual = inferExpr(stmt.value, model, stmt.value.start);
            const errorResultWrap =
              fnInfo.ret.category === 'result' &&
              actual.category === 'named' &&
              actual.name === 'Error';
            const err = errorResultWrap
              ? null
              : checkAssignability(fnInfo.ret, actual, { allowResultWrap: true });
            if (err) {
              typeError(err.replace("cannot assign '", "cannot return '"), stmt.value.start, stmt.value.end);
            }
          }
          break;
        case 'expr':
          walkExprChecks(stmt.expr, model);
          break;
        default:
          break;
      }
    }

    for (const stmt of body) walkStmt(stmt);
  }

  // -- run the passes ---------------------------------------------------------

  for (const decl of program.decls) {
    registerTopDecl(decl);
  }

  for (const decl of program.decls) {
    if (!('decl' in decl)) continue;
    if (decl.decl === 'fn') {
      analyzeFnBody(decl, undefined);
    } else if (decl.decl === 'struct') {
      for (const member of decl.members) {
        if (member.decl === 'fn') analyzeFnBody(member, decl.name.value);
      }
    } else if (decl.decl === 'var') {
      checkVarDecl(decl, undefined, { line: 0, column: 0 });
    }
  }

  return analysis;

  // -- expression typing ------------------------------------------------------

  function resolveCallee(callee: Expr, model: FnModel | undefined, pos: CrowPos): FnInfo | undefined {
    if (callee.expr === 'ident') {
      return analysis.functions.get(callee.name);
    }
    if (callee.expr === 'member') {
      const segments = memberPath(callee);
      if (segments.length >= 2) {
        const root = segments[0];
        const methodName = segments[segments.length - 1];
        // static-style call on a struct name
        const structInfo = analysis.structs.get(root);
        if (structInfo) {
          return structInfo.methods.find((m) => m.name === methodName);
        }
        const varInfo = resolveVar(root, model, pos);
        if (varInfo) {
          const struct = lookupStructOfType(varInfo.type);
          if (struct) {
            return struct.methods.find((m) => m.name === methodName);
          }
        }
      }
      const owner = lookupStructOfType(inferExpr(callee.obj, model, pos));
      if (owner) {
        return owner.methods.find((method) => method.name === callee.name.name);
      }
    }
    return undefined;
  }

  function resolveVar(name: string, model: FnModel | undefined, pos: CrowPos): VarInfo | undefined {
    if (model) {
      for (const scope of [...model.scopes].reverse()) {
        if (!containsPos(scope.start, scope.end, pos)) continue;
        const found = scope.vars.get(name);
        if (found) return found;
      }
      const param = model.params.get(name);
      if (param) return param;
    }
    return analysis.globals.get(name);
  }

  function structLiteralType(literal: StructLiteralExpr): CrowType {
    const name = rootIdentName(literal.typeName);
    if (name === undefined) return UNKNOWN;
    return {
      category: literal.typeArguments ? 'generic' : 'named',
      name,
      genericArgs: literal.typeArguments?.map(typeFromNode),
    };
  }

  function foldIntegerBinary(
    op: string,
    left: CrowType,
    right: CrowType,
    resultType: CrowType,
  ): bigint | undefined {
    if (
      resultType.category !== 'int' ||
      !left.isLiteral ||
      left.literalValue === undefined ||
      !right.isLiteral ||
      right.literalValue === undefined
    ) {
      return undefined;
    }

    const info = INT_TYPES[resultType.name ?? ''];
    const range = resultType.name ? intRange(resultType.name) : null;
    if (!info || !range) return undefined;
    const bits = BigInt(info.size * 8);
    const modulus = 1n << bits;
    const convert = (value: bigint) => (info.signed ? value : ((value % modulus) + modulus) % modulus);
    const a = convert(left.literalValue);
    const b = right.literalValue;
    const convertedRight = convert(b);
    let value: bigint;

    switch (op) {
      case '+': value = a + convert(b); break;
      case '-': value = a - convert(b); break;
      case '*': value = a * convert(b); break;
      case '/':
        if (convertedRight === 0n) return undefined;
        value = a / convertedRight;
        break;
      case '%':
        if (convertedRight === 0n) return undefined;
        value = a % convertedRight;
        break;
      case '&': value = a & convert(b); break;
      case '|': value = a | convert(b); break;
      case '^': value = a ^ convert(b); break;
      case '<<':
      case '>>':
        if (b < 0n || b >= bits || (info.signed && a < 0n)) return undefined;
        value = op === '<<' ? a << b : a >> b;
        break;
      default:
        return undefined;
    }

    if (!info.signed) return ((value % modulus) + modulus) % modulus;
    return value >= range[0] && value <= range[1] ? value : undefined;
  }

  function inferExpr(expr: Expr, model: FnModel | undefined, pos: CrowPos): CrowType {
    switch (expr.expr) {
      case 'literal':
        switch (expr.literalKind) {
          case 'int': {
            const literalValue = parseIntLiteral(expr.value);
            const name = integerLiteralType(literalValue);
            if (
              literalValue === undefined &&
              !syntaxDiagnostics.some(
                (diagnostic) =>
                  diagnostic.line === expr.start.line &&
                  diagnostic.column === expr.start.column,
              )
            ) {
              typeError(`invalid integer '${expr.value}'`, expr.start, expr.end);
              return UNKNOWN;
            }
            if (literalValue !== undefined && name === undefined) {
              typeError(`integer '${expr.value}' is too large`, expr.start, expr.end);
              return UNKNOWN;
            }
            return { category: 'int', name, isLiteral: true, literalValue };
          }
          case 'float':
            return { category: 'float', name: 'f64', isLiteral: true };
          case 'string':
            return {
              category: 'str',
              name: 'str',
              isLiteral: true,
              isCharLiteral: isAsciiCharLiteral(expr.value, expr.quote),
            };
          case 'bool':
            return { category: 'bool', name: 'bool' };
          case 'null':
            return { category: 'null' };
          default:
            return UNKNOWN;
        }
      case 'ident': {
        if (expr.name === 'self' && model?.fn.isMethod && model.fn.owner) {
          return { category: 'named', name: model.fn.owner };
        }
        const varInfo = resolveVar(expr.name, model, pos);
        if (varInfo) return varInfo.type;
        if (analysis.functions.has(expr.name)) return UNKNOWN; // function reference
        const struct = analysis.structs.get(expr.name) ?? analysis.unions.get(expr.name);
        if (struct) return { category: 'named', name: struct.name };
        if (PRIMITIVE_TYPES.has(expr.name)) return primitiveFromName(expr.name);
        return UNKNOWN;
      }
      case 'member': {
        const struct = lookupStructOfType(inferExpr(expr.obj, model, pos));
        const field = struct?.fields.find((item) => item.name === expr.name.name);
        if (field) return field.type;
        return UNKNOWN;
      }
      case 'index': {
        const obj = inferExpr(expr.obj, model, pos);
        if (obj.category === 'array') return obj.inner ?? UNKNOWN;
        return UNKNOWN;
      }
      case 'call': {
        const fnInfo = resolveCallee(expr.callee, model, pos);
        const builtin = fnInfo ? undefined : resolveBuiltinCall(expr.callee, model, pos);
        if (fnInfo) return fnInfo.ret;
        if (builtin) return builtin.ret;
        return UNKNOWN;
      }
      case 'binary': {
        if (['<', '<=', '>', '>=', '==', '!=', '&&', '||'].includes(expr.op)) {
          return { category: 'bool', name: 'bool' };
        }
        if (expr.isAssign) return inferExpr(expr.left, model, pos);
        const left = inferExpr(expr.left, model, pos);
        const right = inferExpr(expr.right, model, pos);
        if (
          (expr.op === '+' || expr.op === '-') &&
          left.category === 'pointer' &&
          right.category === 'int'
        ) {
          return left;
        }
        if (
          expr.op === '+' &&
          left.category === 'int' &&
          right.category === 'pointer'
        ) {
          return right;
        }
        if (
          expr.op === '-' &&
          left.category === 'pointer' &&
          right.category === 'pointer' &&
          sameType(left, right)
        ) {
          return { category: 'int', name: 'i64' };
        }
        if (
          (expr.op === '<<' || expr.op === '>>') &&
          left.category === 'int'
        ) {
          const resultType: CrowType = left.name && ['i8', 'i16', 'u8', 'u16'].includes(left.name)
            ? { category: 'int', name: 'i32' }
            : left;
          const literalValue = foldIntegerBinary(expr.op, left, right, resultType);
          return literalValue === undefined
            ? resultType
            : { ...resultType, isLiteral: true, literalValue };
        }
        const resultType = commonNumericType(left, right);
        const literalValue = foldIntegerBinary(expr.op, left, right, resultType);
        return literalValue === undefined
          ? resultType
          : { ...resultType, isLiteral: true, literalValue };
      }
      case 'unary': {
        if (expr.op === '!') return { category: 'bool', name: 'bool' };
        const operand = inferExpr(expr.operand, model, pos);
        if (
          expr.op === '-' &&
          operand.category === 'int' &&
          operand.isLiteral &&
          operand.literalValue !== undefined
        ) {
          return { ...operand, literalValue: -operand.literalValue };
        }
        return operand;
      }
      case 'postfix':
        return inferExpr(expr.operand, model, pos);
      case 'paren':
        return inferExpr(expr.inner, model, pos);
      case 'ternary': {
        const t = inferExpr(expr.whenTrue, model, pos);
        if (t.category !== 'unknown') return t;
        return inferExpr(expr.whenFalse, model, pos);
      }
      case 'array': {
        const arrayItems = expr.elements.map((item) =>
          inferExpr(item, model, item.start),
        );
        return {
          category: 'array',
          inner: arrayItems[0] ?? UNKNOWN,
          length: arrayItems.length,
          isLiteral: true,
          arrayItems,
        };
      }
      case 'struct-literal': {
        return structLiteralType(expr);
      }
      case 'new': {
        return {
          category: 'pointer',
          depth: 1,
          inner: structLiteralType(expr.literal),
        };
      }
      case 'sizeof':
        return { category: 'int', name: 'usize' };
      case 'cast': {
        // A cast yields a value of the target type.
        const target = typeFromNode(expr.targetType);
        return target.category === 'unknown' ? UNKNOWN : target;
      }
      case 'field-init':
        return inferExpr(expr.value, model, pos);
    }
  }

  function lookupStructOfType(type: CrowType): StructInfo | undefined {
    if (type.category === 'named' || type.category === 'generic') {
      return analysis.structs.get(type.name ?? '') ?? analysis.unions.get(type.name ?? '');
    }
    if (type.category === 'pointer' && type.inner) {
      return lookupStructOfType(type.inner);
    }
    return undefined;
  }
}

// ---------------------------------------------------------------------------
// Shared helpers used by the language providers
// ---------------------------------------------------------------------------

export function containsPos(start: CrowPos, end: CrowPos, pos: CrowPos): boolean {
  const afterStart =
    pos.line > start.line || (pos.line === start.line && pos.column >= start.column);
  const beforeEnd =
    pos.line < end.line || (pos.line === end.line && pos.column <= end.column);
  return afterStart && beforeEnd;
}

export function memberPath(expr: Extract<Expr, { expr: 'member' }>): string[] {
  const segments: string[] = [];
  let current: Expr = expr;
  while (current.expr === 'member') {
    segments.unshift(current.name.name);
    current = current.obj;
  }
  if (current.expr === 'ident') {
    segments.unshift(current.name);
    return segments;
  }
  return [];
}

export function rootIdentName(expr: Expr): string | undefined {
  let current: Expr = expr;
  while (current.expr === 'member') current = current.obj;
  if (current.expr === 'ident') return current.name;
  return undefined;
}

/** Resolved symbol kinds for hover/completion. */
export type ResolvedSymbol =
  | { kind: 'var'; info: VarInfo }
  | { kind: 'fn'; info: FnInfo }
  | { kind: 'struct'; info: StructInfo }
  | { kind: 'primitive'; name: string };

export function resolveSymbol(
  analysis: Analysis,
  name: string,
  model: FnModel | undefined,
  pos: CrowPos,
): ResolvedSymbol | undefined {
  if (model) {
    for (const scope of [...model.scopes].reverse()) {
      if (!containsPos(scope.start, scope.end, pos)) continue;
      const found = scope.vars.get(name);
      if (found) return { kind: 'var', info: found };
    }
    const param = model.params.get(name);
    if (param) return { kind: 'var', info: param };
  }
  const varInfo = analysis.globals.get(name);
  if (varInfo) return { kind: 'var', info: varInfo };

  const fn = analysis.functions.get(name);
  if (fn) return { kind: 'fn', info: fn };
  for (const model2 of analysis.fnModels.values()) {
    if (model2.fn.name === name) return { kind: 'fn', info: model2.fn };
  }
  if (name.startsWith('Array_')) {
    const array = structOfType(analysis, { category: 'named', name });
    if (array) return { kind: 'struct', info: array };
  }
  const struct = analysis.structs.get(name);
  if (struct) return { kind: 'struct', info: struct };
  const union = analysis.unions.get(name);
  if (union) return { kind: 'struct', info: union };
  if (PRIMITIVE_TYPES.has(name)) return { kind: 'primitive', name };
  return undefined;
}

/** Find the innermost function model whose body contains the position. */
export function fnModelAt(analysis: Analysis, pos: CrowPos): FnModel | undefined {
  for (const model of analysis.fnModels.values()) {
    if (containsPos(model.fn.start, model.fn.end, pos)) return model;
  }
  return undefined;
}

export function structOfType(analysis: Analysis, type: CrowType): StructInfo | undefined {
  if (type.category === 'pointer') {
    return type.inner ? structOfType(analysis, type.inner) : undefined;
  }
  if (type.category === 'array') {
    const element = type.inner ? typeToString(type.inner) : 'T';
    const safeElement = element.replace(/\*/g, '__ptr').replace(/[^A-Za-z0-9_]/g, '_');
    const name = `Array_${safeElement}_${type.length ?? 'T'}`;
    return generatedArrayStruct(name, type.inner ?? UNKNOWN);
  }
  if (type.category === 'result') {
    const valueType = type.inner ?? UNKNOWN;
    const suffix = valueType.name ?? typeToString(valueType).replace(/[^A-Za-z0-9_]/g, '_');
    const name = `_result_${suffix}`;
    return generatedStruct(name, [
      generatedField('result', valueType),
      generatedField('is_error', primitiveFromName('bool')),
      generatedField('error', { category: 'named', name: 'Error' }),
    ]);
  }
  if (type.category !== 'named' && type.category !== 'generic') return undefined;
  if (type.name?.startsWith('Array_')) return generatedArrayStruct(type.name);

  const declared = analysis.structs.get(type.name ?? '') ?? analysis.unions.get(type.name ?? '');
  if (declared) return declared;
  if (type.name === 'Error') {
    return generatedErrorStruct();
  }
  if (type.name?.startsWith('_result')) {
    const resultTypeName = type.name.startsWith('_result_')
      ? type.name.slice('_result_'.length)
      : '';
    const resultType = primitiveFromName(resultTypeName);
    return generatedStruct(type.name, [
      generatedField('result', resultType.category === 'unknown' ? UNKNOWN : resultType),
      generatedField('is_error', primitiveFromName('bool')),
      generatedField('error', { category: 'named', name: 'Error' }),
    ]);
  }
  return undefined;
}

function generatedArrayStruct(name: string, elementType: CrowType = UNKNOWN): StructInfo {
  const indexType = primitiveFromName('usize');
  return generatedStruct(name, [], [
    generatedMethod(name, 'length', indexType),
    generatedMethod(
      name,
      'set',
      primitiveFromName('bool'),
      [
        { name: 'index', type: indexType },
        { name: 'value', type: elementType },
      ],
    ),
    generatedMethod(
      name,
      'get',
      { category: 'result', inner: elementType },
      [{ name: 'index', type: indexType }],
    ),
  ]);
}

function generatedStruct(
  name: string,
  fields: FieldInfo[],
  methods: FnInfo[] = [],
): StructInfo {
  const pos: CrowPos = { line: 0, column: 0 };
  return {
    name,
    isUnion: false,
    fields,
    methods,
    generics: [],
    isPublic: true,
    doc: [],
    start: pos,
    end: pos,
  };
}

function generatedErrorStruct(): StructInfo {
  return generatedStruct('Error', [
    generatedField('file', primitiveFromName('str')),
    generatedField('message', primitiveFromName('str')),
    generatedField('line', primitiveFromName('i32')),
    generatedField('column', primitiveFromName('i32')),
  ], [generatedMethod('Error', 'free', primitiveFromName('void'))]);
}

function generatedField(name: string, type: CrowType): FieldInfo {
  return {
    name,
    type,
    isPublic: true,
    start: { line: 0, column: 0 },
  };
}

function generatedMethod(
  owner: string,
  name: string,
  ret: CrowType,
  params: { name: string; type: CrowType }[] = [],
): FnInfo {
  const pos: CrowPos = { line: 0, column: 0 };
  const nameToken: NameToken = { value: name, start: pos, end: pos };
  const returnType = generatedTypeNode(ret, pos);
  const nodeParams: Param[] = params.map((param) => ({
    name: { value: param.name, start: pos, end: pos },
    type: generatedTypeNode(param.type, pos),
    start: pos,
    end: pos,
  }));
  const node: FnProto = {
    decl: 'fn-proto',
    name: nameToken,
    params: nodeParams,
    ret: returnType,
    variadic: false,
    isPublic: true,
    start: pos,
    end: pos,
  };
  return {
    name,
    params,
    ret,
    variadic: false,
    isPublic: true,
    isMethod: true,
    owner,
    doc: [],
    node,
    start: pos,
    end: pos,
  };
}

function generatedTypeNode(type: CrowType, pos: CrowPos): TypeNode {
  switch (type.category) {
    case 'pointer':
      return {
        kind: 'pointer',
        depth: type.depth ?? 1,
        inner: generatedTypeNode(type.inner ?? UNKNOWN, pos),
        start: pos,
        end: pos,
      };
    case 'array':
      return {
        kind: 'array',
        inner: generatedTypeNode(type.inner ?? UNKNOWN, pos),
        start: pos,
        end: pos,
      };
    case 'result':
      return {
        kind: 'result',
        inner: generatedTypeNode(type.inner ?? UNKNOWN, pos),
        start: pos,
        end: pos,
      };
    case 'named':
    case 'generic':
      return {
        kind: 'named',
        path: [type.name ?? 'unknown'],
        genericArgs: type.genericArgs?.map((arg) => generatedTypeNode(arg, pos)),
        start: pos,
        end: pos,
      };
    case 'unknown':
      return { kind: 'named', path: ['unknown'], start: pos, end: pos };
    default:
      return {
        kind: 'primitive',
        name: type.name ?? type.category,
        start: pos,
        end: pos,
      };
  }
}

export function visibleLocals(model: FnModel, pos: CrowPos): VarInfo[] {
  const result: VarInfo[] = [];
  const seen = new Set<string>();
  for (const scope of [...model.scopes].reverse()) {
    if (!containsPos(scope.start, scope.end, pos)) continue;
    for (const v of scope.vars.values()) {
      if (seen.has(v.name)) continue;
      if (v.start.line > pos.line) continue; // declared after the cursor
      seen.add(v.name);
      result.push(v);
    }
  }
  for (const p of model.params.values()) {
    if (!seen.has(p.name)) {
      seen.add(p.name);
      result.push(p);
    }
  }
  return result;
}
