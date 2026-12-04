// Recursive-descent parser for the Crow language.
// Port of compiler/parser.py, adapted for editor tooling:
//  - parses pre-tokenized input (tokenize() in lexer.ts)
//  - never aborts on the first error; it records diagnostics and resynchronizes
//    at statement boundaries so a broken file still yields a usable AST.

import {
  BlockStmt, CrowComment, CrowDiagnostic, CrowPos, DoWhileStmt, Expr, ExprStmt, Field, FieldInitExpr,
  ForStmt, FnDecl, FnProto, IfStmt, ImportDecl, IncludeDecl, Param, Program, ReturnStmt,
  Stmt, StructDecl, StructLiteralExpr, StructMember, SwitchCase, SwitchStmt, TopDecl,
  TypeNode, UnionDecl, VarDecl, VarInit, WhileStmt, NameToken,
} from './ast';
import { KEYWORD, PRIMITIVE_TYPES, Token, TokenType, tokenize } from './lexer';

export class ParseError extends Error {
  constructor(
    message: string,
    public line: number,
    public column: number,
  ) {
    super(message);
  }
}

const TOKEN_TYPE_NAMES: Record<string, string> = {
  idn: 'identifier',
  str: 'string',
  int: 'integer',
  num: 'number',
  key: 'keyword',
  sym: 'symbol',
  eof: 'end of file',
};

type VariableKeyword = typeof KEYWORD.VAR | typeof KEYWORD.LET | typeof KEYWORD.CONST;

const DECL_KEYWORDS: ReadonlyMap<string, VariableKeyword> = new Map([
  [KEYWORD.VAR, KEYWORD.VAR],
  [KEYWORD.LET, KEYWORD.LET],
  [KEYWORD.CONST, KEYWORD.CONST],
]);

const UNARY_OPERATORS = new Set(['!', '+', '++', '-', '--']);
const POSTFIX_OPERATORS = new Set(['++', '--']);

const ASSIGN_OPS = ['=', '*=', '/=', '%=', '+=', '-=', '<<=', '>>=', '&=', '|=', '^='];

// Keywords that start a fresh statement; used to resynchronize after errors.
const STATEMENT_STARTERS: ReadonlySet<string> = new Set([
  KEYWORD.FN, KEYWORD.STRUCT, KEYWORD.UNION, KEYWORD.PUB, KEYWORD.IMPORT, KEYWORD.INCLUDE,
  KEYWORD.VAR, KEYWORD.CONST, KEYWORD.LET, KEYWORD.IF, KEYWORD.SWITCH, KEYWORD.FOR,
  KEYWORD.WHILE, KEYWORD.DO, KEYWORD.RETURN, KEYWORD.BREAK, KEYWORD.CONTINUE,
  KEYWORD.CASE, KEYWORD.DEFAULT,
]);

export interface ParseResult {
  program: Program;
  diagnostics: CrowDiagnostic[];
  tokens: Token[];
  comments: CrowComment[];
}

class Parser {
  private tokens: Token[];
  private index = 0;
  private diagnostics: CrowDiagnostic[] = [];
  private lastEnd: CrowPos = { line: 0, column: 0 };

  constructor(private maxDiagnostics: number) {
    this.tokens = [];
  }

  // -- plumbing -------------------------------------------------------------

  parse(content: string, maxDiagnostics: number): ParseResult {
    this.maxDiagnostics = maxDiagnostics;
    this.diagnostics = [];
    const lex = tokenize(content);
    this.tokens = lex.tokens;
    for (const err of lex.errors) this.pushDiagnostic(err);

    const decls = this.parseTopLevelList();
    this.expect('eof');
    const program: Program = {
      decls,
      start: { line: 0, column: 0 },
      end: this.lastEnd,
    };
    return { program, diagnostics: this.diagnostics, tokens: this.tokens, comments: lex.comments };
  }

  private get lookahead(): Token {
    return this.tokens[Math.min(this.index, this.tokens.length - 1)];
  }

  private atEof(): boolean {
    return this.tokens[Math.min(this.index, this.tokens.length - 1)].type === 'eof';
  }

  private pushDiagnostic(d: CrowDiagnostic): void {
    if (this.diagnostics.length < this.maxDiagnostics) {
      this.diagnostics.push(d);
    }
  }

  private fail(message: string, at: CrowPos): never {
    throw new ParseError(message, at.line, at.column);
  }

  private describe(token: Token): string {
    if (token.type === 'eof') return 'end of file';
    return `'${token.value}'`;
  }

  private raiseExpected(what: string): never {
    const la = this.lookahead;
    this.fail(`expected ${what}, found ${this.describe(la)}`, la.start);
  }

  private check(expected: string | TokenType): boolean {
    const token = this.lookahead;
    if (expected === 'eof') return token.type === 'eof';
    if (typeof expected === 'string') {
      return (
        token.value === expected && (token.type === 'sym' || token.type === 'key')
      );
    }
    return token.type === expected;
  }

  private checkAny(expected: string[]): boolean {
    for (const e of expected) {
      if (this.check(e)) return true;
    }
    return false;
  }

  private consume(): Token {
    const token = this.lookahead;
    if (this.index < this.tokens.length - 1) this.index += 1;
    this.lastEnd = token.end;
    return token;
  }

  private expect(expected: string | TokenType): Token {
    if (this.check(expected)) {
      return this.consume();
    }
    if (typeof expected === 'string') {
      this.raiseExpected(`'${expected}'`);
    } else {
      this.raiseExpected(TOKEN_TYPE_NAMES[expected] ?? expected);
    }
  }

  private recordError(message: string, line: number, column: number): void {
    this.pushDiagnostic({
      message,
      line,
      column,
      endLine: line,
      endColumn: column + 1,
      severity: 'error',
      source: 'crowc',
    });
  }

  /** Recover from a ParseError: skip to the next statement boundary. */
  private synchronize(): void {
    while (this.lookahead.type !== 'eof') {
      const la = this.lookahead;
      if (la.type === 'sym' && la.value === ';') {
        this.consume();
        return;
      }
      if (la.type === 'sym' && la.value === '}') {
        return; // let the enclosing block close
      }
      if (la.type === 'key' && STATEMENT_STARTERS.has(la.value)) {
        return;
      }
      this.consume();
    }
  }

  /** Generic list runner with per-element error recovery. */
  private parseList<T>(
    element: () => T | null,
    opts: { delimiter?: string; what?: string; allowTrailing?: boolean } = {},
  ): T[] {
    const items: T[] = [];
    const { delimiter, what = 'element', allowTrailing = false } = opts;
    let expectingElement = false;

    while (this.lookahead.type !== 'eof') {
      if (delimiter && this.check('}')) break;
      let item: T | null = null;
      const beforeCatch = this.index;
      try {
        item = element.call(this);
      } catch (e) {
        if (e instanceof ParseError) {
          this.recordError(e.message, e.line, e.column);
          this.synchronize();
          if (this.atEof()) break;
          if (this.index === beforeCatch && !(this.check('}') && delimiter !== undefined)) {
            this.consume(); // guarantee progress even when sync lands on a starter keyword
          }
          expectingElement = false;
          continue;
        }
        throw e;
      }
      if (item === null) {
        if (expectingElement) {
          this.raiseExpected(`${what} after '${delimiter}'`);
        }
        break;
      }
      items.push(item);
      if (delimiter) {
        if (!this.check(delimiter)) break;
        this.consume();
        expectingElement = true;
        if (allowTrailing && this.check('}')) break;
      }
    }
    return items;
  }

  // -- top level ------------------------------------------------------------

  private parseTopLevelList(): TopDecl[] {
    const decls: TopDecl[] = [];
    while (this.lookahead.type !== 'eof') {
      let decl: TopDecl | null = null;
      const beforeDecl = this.index;
      try {
        decl = this.parseTopLevelStatement();
      } catch (e) {
        if (e instanceof ParseError) {
          this.recordError(e.message, e.line, e.column);
          this.synchronize();
          if (this.index === beforeDecl && !this.atEof()) {
            this.consume(); // guarantee progress
          }
          continue;
        }
        throw e;
      }
      if (decl === null) {
        if (this.atEof()) break;
        const la = this.lookahead;
        this.recordError(`expected declaration, found ${this.describe(la)}`, la.start.line, la.start.column);
        // skip the offending token (e.g. a stray `}`) and keep going
        this.consume();
        continue;
      }
      decls.push(decl);
    }
    return decls;
  }

  private parseTopLevelStatement(): TopDecl | null {
    if (this.check(KEYWORD.IMPORT)) return this.parseImportStatement();
    if (this.check(KEYWORD.INCLUDE)) return this.parseIncludeStatement();
    if (this.check(KEYWORD.PUB)) {
      const modifierPos = this.lookahead.start;
      this.expect(KEYWORD.PUB);
      if (
        !this.checkAny([KEYWORD.STRUCT, KEYWORD.UNION, KEYWORD.FN, KEYWORD.VAR, KEYWORD.CONST])
      ) {
        this.raiseExpected(`'struct', 'union', 'fn', 'var' or 'const' after 'pub'`);
      }
      const inner = this.parseTopLevelStatement();
      if (inner && 'decl' in inner) {
        if (
          inner.decl === 'fn' || inner.decl === 'struct' || inner.decl === 'union' || inner.decl === 'var'
        ) {
          inner.isPublic = true;
          (inner as TopDecl & { start: CrowPos }).start = modifierPos;
        } else if (inner.decl === 'fn-proto') {
          inner.isPublic = true;
          inner.start = modifierPos;
        }
      }
      return inner;
    }
    if (this.check(KEYWORD.STRUCT)) return this.parseStructDeclaration();
    if (this.check(KEYWORD.UNION)) return this.parseUnionDeclaration();
    if (this.check(KEYWORD.FN)) return this.parseFunctionDeclaration(false);
    if (this.check(KEYWORD.VAR) || this.check(KEYWORD.CONST)) {
      return this.parseVariableDeclaration(
        this.lookahead.value as typeof KEYWORD.VAR | typeof KEYWORD.CONST,
        false,
      );
    }
    // Any other statement, including `let`, blocks, `if` and loops.
    return this.parseBlockLevelStatement();
  }

  private parseImportStatement(): ImportDecl {
    const start = this.lookahead.start;
    this.expect(KEYWORD.IMPORT);
    const module = this.parseString(false) as Extract<Expr, { expr: 'literal' }>;
    let alias: ImportDecl['alias'];
    if (this.check(KEYWORD.AS)) {
      this.expect(KEYWORD.AS);
      alias = this.parseName(false)!;
    }
    this.expect(';');
    return { decl: 'import', module, alias, start, end: this.lastEnd };
  }

  private parseIncludeStatement(): IncludeDecl {
    const parseFnParameter = (): Param | null => {
      const pos = this.lookahead.start;
      if (this.lookahead.value === '...') return null;
      const name = this.parseName(true);
      if (name === null) return null;
      this.expect(':');
      if (this.check(KEYWORD.CONST)) this.expect(KEYWORD.CONST);
      const paramType = this.parseType();
      return { name, type: paramType, start: pos, end: this.lastEnd };
    };

    const parseVarDeclInside = (keyword: string): VarDecl => {
      const start = this.lookahead.start;
      this.expect(keyword as typeof KEYWORD.VAR | typeof KEYWORD.CONST);
      const inits: VarInit[] = [];
      // Declarations always need at least one name.
      const parseInitializer = (): VarInit => {
        const initStart = this.lookahead.start;
        const vname = this.parseName(false)!;
        this.expect(':');
        const vtype = this.parseType();
        return { name: vname, type: vtype, start: initStart, end: this.lastEnd };
      };
      const head = this.parseList(parseInitializer, { delimiter: ',', what: 'declaration' });
      inits.push(...head);
      this.expect(';');
      return {
        decl: 'var',
        varKind: keyword as typeof KEYWORD.VAR | typeof KEYWORD.CONST,
        inits,
        isPublic: false,
        start,
        end: this.lastEnd,
      };
    };

    const parseCFunctionProto = (): FnProto => {
      const start = this.lookahead.start;
      this.expect(KEYWORD.FN);
      const name = this.parseName(false)!;
      this.expect('(');
      const params: Param[] = [];
      const head = parseFnParameter();
      let tail = head;
      if (head !== null) params.push(head);
      while (tail !== null && this.check(',')) {
        this.expect(',');
        const param = parseFnParameter();
        if (param === null) break;
        params.push(param);
        tail = param;
      }
      const variadic = this.lookahead.value === '...';
      if (variadic) this.expect('...');
      this.expect(')');
      this.expect(':');
      const ret = this.parseType();
      this.expect(';');
      return {
        decl: 'fn-proto', name, params, ret, variadic, isPublic: false, start, end: this.lastEnd,
      };
    };

    const parseIncludeBody = (): FnProto | VarDecl | null => {
      if (this.check(KEYWORD.VAR) || this.check(KEYWORD.CONST)) {
        return parseVarDeclInside(this.lookahead.value);
      }
      if (this.check(KEYWORD.FN)) return parseCFunctionProto();
      return null;
    };

    const start = this.lookahead.start;
    this.expect(KEYWORD.INCLUDE);
    const file = this.parseString(false) as Extract<Expr, { expr: 'literal' }>;
    this.expect('{');
    const protos = this.parseList(parseIncludeBody.bind(this), { what: 'C prototype' });
    this.expect('}');
    return { decl: 'include', file, protos, start, end: this.lastEnd };
  }

  private parseFieldDeclaration(modifierPos: CrowPos | null): Field {
    const fieldPos = this.lookahead.start;
    const name = this.parseName(false)!;
    this.expect(':');
    const type = this.parseType();
    this.expect(';');
    return { decl: 'field', name, type, isPublic: modifierPos !== null, start: modifierPos ?? fieldPos, end: this.lastEnd };
  }

  private parseStructDeclaration(): StructDecl {
    const parseStructField = (): StructMember | null => {
      const modifierPos = this.check(KEYWORD.PUB) ? this.lookahead.start : null;
      if (modifierPos !== null) this.expect(KEYWORD.PUB);

      // Method
      if (this.check(KEYWORD.FN)) {
        const method = this.parseFunctionDeclaration(true);
        method.isPublic = modifierPos !== null;
        if (modifierPos !== null) method.start = modifierPos;
        return method;
      }

      // Field
      if (this.lookahead.type === 'idn') {
        return this.parseFieldDeclaration(modifierPos);
      }

      if (modifierPos !== null) {
        this.raiseExpected(`field or method after 'pub'`);
      }
      return null;
    };

    const start = this.lookahead.start;
    this.expect(KEYWORD.STRUCT);
    const name = this.parseName(false)!;
    const generics: string[] = [];
    if (this.check('<')) {
      this.parseGenericParameterNames(generics);
    }
    this.expect('{');
    const members = this.parseList(parseStructField.bind(this), { what: 'field' });
    this.expect('}');
    return { decl: 'struct', name, generics, members, isPublic: false, start, end: this.lastEnd };
  }

  private parseGenericParameterNames(into: string[]): void {
    this.expect('<');
    const names = new Set<string>();
    while (true) {
      const parameter = this.parseName(false)!;
      if (names.has(parameter.value)) {
        this.recordError(
          `duplicate type parameter '${parameter.value}'`,
          parameter.start.line,
          parameter.start.column,
        );
      }
      names.add(parameter.value);
      into.push(parameter.value);
      if (!this.check(',')) break;
      this.expect(',');
    }
    this.parseGenericClose();
  }

  private parseUnionDeclaration(): UnionDecl {
    const parseUnionField = (): Field | null => {
      const modifierPos = this.check(KEYWORD.PUB) ? this.lookahead.start : null;
      if (modifierPos !== null) this.expect(KEYWORD.PUB);

      if (this.check(KEYWORD.FN)) {
        const la = this.lookahead;
        this.recordError('unions cannot declare methods', la.start.line, la.start.column);
        // consume the whole method to recover
        this.parseFunctionDeclaration(true);
        return null;
      }

      if (this.lookahead.type === 'idn') {
        return this.parseFieldDeclaration(modifierPos);
      }

      if (modifierPos !== null) {
        this.raiseExpected(`field after 'pub'`);
      }
      return null;
    };

    const start = this.lookahead.start;
    this.expect(KEYWORD.UNION);
    const name = this.parseName(false)!;
    this.expect('{');
    const fields = this.parseList(parseUnionField.bind(this), { what: 'field' });
    this.expect('}');
    return { decl: 'union', name, fields, isPublic: false, start, end: this.lastEnd };
  }

  private parseFunctionDeclaration(allowGenerics: boolean): FnDecl {
    const parseFnParameter = (): Param | null => {
      const pos = this.lookahead.start;
      const name = this.parseName(true);
      if (name === null) return null;
      this.expect(':');
      const paramType = this.parseType();
      return { name, type: paramType, start: pos, end: this.lastEnd };
    };

    const start = this.lookahead.start;
    this.expect(KEYWORD.FN);
    const name = this.parseName(false)!;
    const generics: string[] = [];
    if (allowGenerics && this.check('<')) {
      this.parseGenericParameterNames(generics);
    }
    this.expect('(');
    const params = this.parseList(parseFnParameter.bind(this), { delimiter: ',', what: 'parameter' });
    this.expect(')');
    this.expect(':');
    const ret = this.parseType();
    this.expect('{');
    const body = this.parseStatementList();
    this.expect('}');
    return {
      decl: 'fn', name, generics, params, ret, body, isPublic: false, isMethod: false, start, end: this.lastEnd,
    };
  }

  private parseVariableDeclaration(keyword: VariableKeyword, isPublic: boolean): VarDecl {
    const start = this.lookahead.start;
    this.expect(keyword);

    const parseInitializer = (): VarInit => {
      // Declarations always need at least one name, and a name after every ',',
      // so a missing identifier is an error here rather than the end of the list.
      const initStart = this.lookahead.start;
      const vname = this.parseName(false)!;
      this.expect(':');
      const vtype = this.parseType();
      let value: Expr | undefined;
      if (this.check('=')) {
        this.expect('=');
        value = this.parseExpression(false) as Expr;
      }
      return { name: vname, type: vtype, value, start: initStart, end: this.lastEnd };
    };

    const inits = this.parseList(parseInitializer.bind(this), { delimiter: ',', what: 'declaration' });
    this.expect(';');
    return { decl: 'var', varKind: keyword, inits, isPublic, start, end: this.lastEnd };
  }

  // -- statements -----------------------------------------------------------

  private parseStatementList(): Stmt[] {
    return this.parseList<Stmt>(this.parseBlockLevelStatement.bind(this), { what: 'statement' });
  }

  private parseBlockLevelStatement(): Stmt | null {
    if (this.check('{')) return this.parseBlockStatement();
    if (this.check(KEYWORD.LET) || this.check(KEYWORD.CONST)) {
      const kw = this.lookahead.value as typeof KEYWORD.LET | typeof KEYWORD.CONST;
      return this.parseVariableDeclaration(kw, false);
    }
    if (this.check(KEYWORD.IF)) return this.parseIfStatement();
    if (this.check(KEYWORD.SWITCH)) return this.parseSwitchStatement();
    if (this.check(KEYWORD.FOR)) return this.parseForStatement();
    if (this.check(KEYWORD.WHILE)) return this.parseWhileStatement();
    if (this.check(KEYWORD.DO)) return this.parseDoWhileStatement();
    if (this.check(KEYWORD.CONTINUE)) return this.parseContinueStatement();
    if (this.check(KEYWORD.BREAK)) return this.parseBreakStatement();
    if (this.check(KEYWORD.RETURN)) return this.parseReturnStatement();
    return this.parseExpressionStatement();
  }

  private parseBlockStatement(): BlockStmt {
    const start = this.lookahead.start;
    this.expect('{');
    const stmts = this.parseStatementList();
    this.expect('}');
    return { stmt: 'block', stmts, start, end: this.lastEnd };
  }

  private parseIfStatement(): IfStmt {
    const parseIfBranch = (): Stmt => {
      if (this.check(':')) {
        // `if (cond): expr, ...;` inline branch
        const pos = this.lookahead.start;
        this.expect(':');
        const exprs = this.parseList<Expr>(this.parseRequiredExpression.bind(this), {
          delimiter: ',',
          what: 'expression',
        });
        this.expect(';');
        if (exprs.length === 1) {
          return { stmt: 'expr', expr: exprs[0], start: pos, end: this.lastEnd };
        }
        // multiple expressions: wrap into a block of expression statements
        const stmts: Stmt[] = exprs.map((e) => ({ stmt: 'expr' as const, expr: e, start: e.start, end: e.end }));
        return { stmt: 'block', stmts, start: pos, end: this.lastEnd };
      }
      return this.parseBlockLevelStatement() as Stmt;
    };

    const start = this.lookahead.start;
    this.expect(KEYWORD.IF);
    this.expect('(');
    const cond = this.parseExpression(false) as Expr;
    this.expect(')');
    const thenBranch = parseIfBranch.call(this);
    if (thenBranch === null || thenBranch === undefined) {
      this.raiseExpected('statement after if condition');
    }
    let elseBranch: Stmt | undefined;
    if (this.check(KEYWORD.ELSE)) {
      this.expect(KEYWORD.ELSE);
      const branch = parseIfBranch.call(this);
      if (branch === null || branch === undefined) {
        this.raiseExpected('statement after else');
      }
      elseBranch = branch;
    }
    return { stmt: 'if', cond, then: thenBranch, else: elseBranch, start, end: this.lastEnd };
  }

  private parseSwitchStatement(): SwitchStmt {
    const start = this.lookahead.start;
    this.expect(KEYWORD.SWITCH);
    this.expect('(');
    const expr = this.parseExpression(false) as Expr;
    this.expect(')');
    this.expect('{');
    const cases: SwitchCase[] = [];
    let defaultCase: Stmt[] | undefined;
    let hasDefault = false;

    while (this.lookahead.type !== 'eof') {
      if (this.check(KEYWORD.CASE)) {
        const caseStart = this.lookahead.start;
        this.expect(KEYWORD.CASE);
        const caseExprs = this.parseList<Expr>(this.parseRequiredExpression.bind(this), {
          delimiter: ',',
          what: 'case expression',
        });
        this.expect(':');
        const caseBody = this.parseStatementList();
        cases.push({ exprs: caseExprs, body: caseBody, start: caseStart, end: this.lastEnd });
      } else if (this.check(KEYWORD.DEFAULT)) {
        const la = this.lookahead;
        if (hasDefault) {
          this.recordError('duplicate default case', la.start.line, la.start.column);
        }
        this.expect(KEYWORD.DEFAULT);
        this.expect(':');
        defaultCase = this.parseStatementList();
        hasDefault = true;
      } else {
        if (!this.check('}')) {
          this.raiseExpected(`'case', 'default' or '}'`);
        }
        break;
      }
    }
    this.expect('}');
    return { stmt: 'switch', expr, cases, defaultCase, start, end: this.lastEnd };
  }

  private parseForStatement(): ForStmt {
    const parseForInit = (): VarDecl | ExprStmt | null => {
      if (this.check(KEYWORD.VAR) || this.check(KEYWORD.LET) || this.check(KEYWORD.CONST)) {
        const kw = this.lookahead.value as VariableKeyword;
        return this.parseVariableDeclaration(kw, false);
      }
      const start = this.lookahead.start;
      const expr = this.parseExpression(true);
      this.expect(';');
      if (expr === null) return null;
      return { stmt: 'expr', expr, start, end: this.lastEnd };
    };

    const start = this.lookahead.start;
    this.expect(KEYWORD.FOR);
    this.expect('(');
    const init = parseForInit.call(this) ?? undefined;
    const cond = this.parseExpression(true) ?? undefined;
    this.expect(';');
    const mutation = this.parseExpression(true) ?? undefined;
    this.expect(')');
    const body = this.parseBlockLevelStatement();
    if (body === null) {
      this.raiseExpected('statement after for clause');
    }
    return { stmt: 'for', init, cond, mutation, body, start, end: this.lastEnd };
  }

  private parseWhileStatement(): WhileStmt {
    const start = this.lookahead.start;
    this.expect(KEYWORD.WHILE);
    this.expect('(');
    const cond = this.parseExpression(false) as Expr;
    this.expect(')');
    const body = this.parseBlockLevelStatement();
    if (body === null) {
      this.raiseExpected('statement after while condition');
    }
    return { stmt: 'while', cond, body, start, end: this.lastEnd };
  }

  private parseDoWhileStatement(): DoWhileStmt {
    const start = this.lookahead.start;
    this.expect(KEYWORD.DO);
    const body = this.parseBlockLevelStatement();
    if (body === null) {
      this.raiseExpected('statement after do');
    }
    this.expect(KEYWORD.WHILE);
    this.expect('(');
    const cond = this.parseExpression(false) as Expr;
    this.expect(')');
    this.expect(';');
    return { stmt: 'do-while', body, cond, start, end: this.lastEnd };
  }

  private parseContinueStatement(): Stmt {
    const start = this.lookahead.start;
    this.expect(KEYWORD.CONTINUE);
    this.expect(';');
    return { stmt: 'continue', start, end: this.lastEnd };
  }

  private parseBreakStatement(): Stmt {
    const start = this.lookahead.start;
    this.expect(KEYWORD.BREAK);
    this.expect(';');
    return { stmt: 'break', start, end: this.lastEnd };
  }

  private parseReturnStatement(): ReturnStmt {
    const start = this.lookahead.start;
    this.expect(KEYWORD.RETURN);
    const value = this.parseExpression(true) ?? undefined;
    this.expect(';');
    return { stmt: 'return', value, start, end: this.lastEnd };
  }

  private parseExpressionStatement(): Stmt | null {
    const start = this.lookahead.start;
    if (this.check(';')) {
      while (this.check(';')) this.consume();
      return { stmt: 'empty', start, end: this.lastEnd };
    }

    const expr = this.parseExpression(true);
    if (expr === null) return null;
    this.expect(';');
    return { stmt: 'expr', expr, start, end: this.lastEnd };
  }

  // -- expressions ----------------------------------------------------------

  /** Parse a declaration name token (`fn <name>`, `var <name>: Type`, ...). */
  private parseName(optional: boolean = false): NameToken | null {
    if (this.lookahead.type !== 'idn') {
      if (optional) return null;
      this.raiseExpected('identifier');
    }
    const token = this.consume();
    return { value: token.value, start: token.start, end: token.end };
  }

  private parseIdentifier(optional: boolean): Expr | null {
    if (this.lookahead.type !== 'idn') {
      if (optional) return null;
      this.raiseExpected('identifier');
    }
    const token = this.consume();
    return { expr: 'ident', name: token.value, start: token.start, end: token.end };
  }

  private parseString(optional: boolean): Expr | null {
    if (this.lookahead.type !== 'str') {
      if (optional) return null;
      this.raiseExpected('string');
    }
    const token = this.consume();
    const raw = token.value.slice(1, -1);
    return {
      expr: 'literal',
      literalKind: 'string',
      value: raw,
      quote: token.value[0],
      start: token.start,
      end: token.end,
    };
  }

  private parseTerminal(): Expr | null {
    const token = this.lookahead;

    if (token.type === 'idn') return this.parseIdentifier(false);
    if (token.type === 'str') return this.parseString(false);

    let literalKind: 'int' | 'float' | 'bool' | 'null' | null = null;
    if (token.type === 'int') literalKind = 'int';
    else if (token.type === 'num') literalKind = 'float';
    else if (
      token.type === 'key' &&
      (token.value === KEYWORD.TRUE || token.value === KEYWORD.FALSE)
    ) literalKind = 'bool';
    else if (token.type === 'key' && token.value === KEYWORD.NULL) literalKind = 'null';

    if (literalKind === null) return null; // not an expression
    this.consume();
    return { expr: 'literal', literalKind, value: token.value, start: token.start, end: token.end };
  }

  private parsePrimary(): Expr | null {
    if (this.check('(')) return this.parseParentheses();
    if (this.check('[')) return this.parseArray();

    if (this.check(KEYWORD.SIZEOF)) {
      const pos = this.lookahead.start;
      this.expect(KEYWORD.SIZEOF);
      this.expect('(');
      const typeNode = this.parseType();
      this.expect(')');
      return { expr: 'sizeof', typeNode, start: pos, end: this.lastEnd };
    }

    if (this.check(KEYWORD.NEW)) return this.parseNew();

    // A name directly followed by `{` starts a struct or union literal.
    if (this.lookahead.type === 'idn') {
      let name = this.parseIdentifier(false) as Expr;
      let typeArguments: TypeNode[] | undefined;
      if (this.check('.')) {
        this.expect('.');
        const member = this.parseIdentifier(false) as Extract<Expr, { expr: 'ident' }>;
        name = { expr: 'member', obj: name, name: member, start: name.start, end: member.end };
        if (this.check('<') && this.genericCallAhead()) {
          this.parseGenericArguments(); // consumed for lookups elsewhere
        }
      }
      if (this.check('<') && this.genericLiteralAhead()) {
        typeArguments = this.parseGenericArguments();
      }
      if (this.check('{')) {
        return this.parseStructLiteral(name, typeArguments);
      }
      return name;
    }

    return this.parseTerminal();
  }

  private parseNew(): Expr {
    const pos = this.lookahead.start;
    this.expect(KEYWORD.NEW);
    const typeName = this.parseNamedType() as Extract<TypeNode, { kind: 'named' }>;
    const nameExpr: Expr = {
      expr: 'ident',
      name: typeName.path.join('.'),
      start: typeName.start,
      end: typeName.end,
    };
    const literal = this.parseStructLiteral(nameExpr, typeName.genericArgs);
    return { expr: 'new', literal, start: pos, end: this.lastEnd };
  }

  private parseStructLiteral(
    typeName: Expr,
    typeArguments?: TypeNode[],
  ): StructLiteralExpr {
    const names = new Set<string>();

    const parseFieldInitializer = (): FieldInitExpr => {
      const name = this.parseName(false)!;
      if (names.has(name.value)) {
        this.recordError(`duplicate field '${name.value}'`, name.start.line, name.start.column);
      }
      names.add(name.value);
      this.expect('=');
      const value = this.parseExpression(false) as Expr;
      return { expr: 'field-init', name, value, start: name.start, end: this.lastEnd };
    };

    const start = typeName.start;
    this.expect('{');
    const fields: FieldInitExpr[] = [];
    // no trailing delimiter restriction: the list may be empty and end with a comma
    while (true) {
      const la = this.lookahead;
      if (la.type === 'eof' || (la.type === 'sym' && la.value === '}')) break;
      const beforeField = this.index;
      try {
        fields.push(parseFieldInitializer.call(this));
      } catch (e) {
        if (e instanceof ParseError) {
          this.recordError(e.message, e.line, e.column);
          this.synchronize();
          if (this.index === beforeField && this.lookahead.type !== 'eof') {
            this.consume(); // guarantee progress
          }
          continue;
        }
        throw e;
      }
      if (this.check(',')) {
        this.consume();
      } else {
        break;
      }
    }
    this.expect('}');
    return {
      expr: 'struct-literal',
      typeName,
      typeArguments,
      fields,
      start,
      end: this.lastEnd,
    };
  }

  private parseParentheses(): Expr {
    const pos = this.lookahead.start;
    this.expect('(');
    const inner = this.parseExpression(false) as Expr;
    this.expect(')');
    return { expr: 'paren', inner, start: pos, end: this.lastEnd };
  }

  private parseArray(): Expr {
    const pos = this.lookahead.start;
    this.expect('[');
    const elements = this.parseList<Expr>(this.parseRequiredExpression.bind(this), {
      delimiter: ',',
      what: 'expression',
    });
    this.expect(']');
    return { expr: 'array', elements, start: pos, end: this.lastEnd };
  }

  private parseMemberOrCall(): Expr | null {
    let node = this.parsePrimary();
    if (node === null) return null;

    while (this.checkAny(['.', '[', '('])) {
      if (this.check('.')) {
        this.expect('.');
        const member = this.parseIdentifier(false) as Extract<Expr, { expr: 'ident' }>;
        node = { expr: 'member', obj: node, name: member, start: node.start, end: member.end };
        if (this.check('<') && this.genericCallAhead()) {
          this.parseGenericArguments();
        }
      } else if (this.check('[')) {
        this.expect('[');
        const index = this.parseExpression(false) as Expr;
        this.expect(']');
        node = { expr: 'index', obj: node, index, start: node.start, end: this.lastEnd };
      } else if (this.check('(')) {
        this.expect('(');
        const args = this.parseList<Expr>(this.parseArgument.bind(this), {
          delimiter: ',',
          what: 'argument',
        });
        this.expect(')');
        node = { expr: 'call', callee: node, args, start: node.start, end: this.lastEnd };
      }
    }

    return node;
  }

  private parseArgument(): Expr | null {
    return this.parseExpression(true);
  }

  private parsePostfix(): Expr | null {
    let node = this.parseMemberOrCall();
    if (node === null) return null;

    if (this.lookahead.type === 'sym' && POSTFIX_OPERATORS.has(this.lookahead.value)) {
      const op = this.consume();
      node = { expr: 'postfix', op: op.value, operand: node, start: node.start, end: op.end };
    }
    return node;
  }

  private parseUnary(): Expr | null {
    let node: Expr | null;
    if (this.lookahead.type === 'sym' && UNARY_OPERATORS.has(this.lookahead.value)) {
      const op = this.lookahead;
      this.expect(op.value);
      const operand = this.parseUnary();
      if (operand === null) {
        this.raiseExpected(`operand after '${op.value}'`);
      }
      node = { expr: 'unary', op: op.value, operand, start: op.start, end: operand.end };
    } else {
      node = this.parsePostfix();
    }
    if (node === null) return null;

    // Cast expression: `value as Type` (chains: `x as i64 as u8`).
    while (this.lookahead.type === 'key' && this.check(KEYWORD.AS)) {
      this.consume(); // 'as'
      const targetType = this.parseType();
      node = {
        expr: 'cast',
        operand: node,
        targetType,
        start: node.start,
        end: this.lastEnd,
      };
    }
    return node;
  }

  private parseBinaryLevel(
    operators: string[],
    next: () => Expr | null,
  ): Expr | null {
    let lhs = next.call(this);
    if (lhs === null) return null;

    while (this.lookahead.type === 'sym' && operators.includes(this.lookahead.value)) {
      const op = this.consume();
      const rhs = next.call(this);
      if (rhs === null) {
        this.raiseExpected(`expression after '${op.value}'`);
      }
      lhs = {
        expr: 'binary',
        op: op.value,
        isAssign: ASSIGN_OPS.includes(op.value),
        left: lhs,
        right: rhs,
        start: lhs.start,
        end: rhs.end,
      };
    }
    return lhs;
  }

  private parseTernary(): Expr | null {
    const cond = this.parseLogicalOr();
    if (cond === null) return null;
    if (!this.check('?')) return cond;

    const position = this.lookahead.start;
    this.expect('?');
    const whenTrue = this.parseExpression(false) as Expr;
    this.expect(':');
    const whenFalse = this.parseTernary();
    if (whenFalse === null) {
      this.raiseExpected(`false expression after ':'`);
    }
    return { expr: 'ternary', cond, whenTrue, whenFalse, start: position, end: whenFalse.end };
  }

  private parseLogicalOr(): Expr | null {
    return this.parseBinaryLevel(['||'], () => this.parseLogicalAnd());
  }

  private parseLogicalAnd(): Expr | null {
    return this.parseBinaryLevel(['&&'], () => this.parseBitwiseOr());
  }

  private parseBitwiseOr(): Expr | null {
    return this.parseBinaryLevel(['|'], () => this.parseBitwiseXor());
  }

  private parseBitwiseXor(): Expr | null {
    return this.parseBinaryLevel(['^'], () => this.parseBitwiseAnd());
  }

  private parseBitwiseAnd(): Expr | null {
    return this.parseBinaryLevel(['&'], () => this.parseEquality());
  }

  private parseEquality(): Expr | null {
    return this.parseBinaryLevel(['==', '!='], () => this.parseRelational());
  }

  private parseRelational(): Expr | null {
    return this.parseBinaryLevel(['<', '<=', '>', '>='], () => this.parseShift());
  }

  private parseShift(): Expr | null {
    return this.parseBinaryLevel(['<<', '>>'], () => this.parseAdditive());
  }

  private parseAdditive(): Expr | null {
    return this.parseBinaryLevel(['+', '-'], () => this.parseMultiplicative());
  }

  private parseMultiplicative(): Expr | null {
    return this.parseBinaryLevel(['*', '/', '%'], () => this.parseUnary());
  }

  private parseAssignment(): Expr | null {
    return this.parseBinaryLevel(ASSIGN_OPS, () => this.parseTernary());
  }

  private parseExpression(optional: boolean): Expr | null {
    const node = this.parseAssignment();
    if (!optional && node === null) {
      this.raiseExpected('expression');
    }
    return node;
  }

  private parseRequiredExpression(): Expr {
    return this.parseExpression(false) as Expr;
  }

  // -- types ----------------------------------------------------------------

  private parseType(): TypeNode {
    if (this.check(KEYWORD.CONST)) this.expect(KEYWORD.CONST);

    if (this.check('!')) {
      const pos = this.lookahead.start;
      this.expect('!');
      return { kind: 'result', inner: this.parseType(), start: pos, end: this.lastEnd };
    }

    if (this.check('*')) {
      const pos = this.lookahead.start;
      let depth = 0;
      while (this.check('*')) {
        depth += 1;
        this.expect('*');
      }
      const inner = this.parseBasicType();
      return { kind: 'pointer', depth, inner, start: pos, end: this.lastEnd };
    }

    if (this.check('[')) {
      const pos = this.lookahead.start;
      this.expect('[');
      const size = this.parseExpression(false) as Expr;
      this.expect(']');
      const inner = this.parseType();
      return { kind: 'array', size, inner, start: pos, end: this.lastEnd };
    }

    return this.parseBasicType();
  }

  private parseBasicType(): TypeNode {
    const token = this.lookahead;
    if (token.type === 'idn') {
      return this.parseNamedType();
    }
    if (token.type === 'key' && PRIMITIVE_TYPES.has(token.value)) {
      this.consume();
      return { kind: 'primitive', name: token.value, start: token.start, end: token.end };
    }
    this.raiseExpected('type');
  }

  private parseNamedType(): TypeNode {
    const base = this.parseIdentifier(false) as Extract<Expr, { expr: 'ident' }>;
    const path: string[] = [base.name];
    let end = base.end;
    if (this.check('.')) {
      this.expect('.');
      const member = this.parseIdentifier(false) as Extract<Expr, { expr: 'ident' }>;
      path.push(member.name);
      end = member.end;
    }
    let genericArgs: TypeNode[] | undefined;
    if (this.check('<')) {
      genericArgs = this.parseGenericArguments();
    }
    return { kind: 'named', path, genericArgs, start: base.start, end };
  }

  private parseGenericArguments(): TypeNode[] {
    this.expect('<');
    const args: TypeNode[] = [this.parseType()];
    while (this.check(',')) {
      this.expect(',');
      args.push(this.parseType());
    }
    this.parseGenericClose();
    return args;
  }

  private parseGenericClose(): void {
    if (this.check('>')) {
      this.expect('>');
      return;
    }
    if (this.check('>>')) {
      // split `>>` into two `>` (e.g. nested generics `Foo<Bar<T>>`)
      const token = this.lookahead;
      this.tokens.splice(
        this.index,
        1,
        { type: 'sym', value: '>', start: token.start, end: token.end },
        {
          type: 'sym',
          value: '>',
          start: token.start,
          end: { line: token.start.line, column: token.start.column + 1 },
        },
      );
      this.expect('>');
      return;
    }
    this.raiseExpected(`'>'`);
  }

  /** Distinguish `method<Args>(...)` from a comparison expression. */
  private genericCallAhead(): boolean {
    const saved = this.index;
    try {
      if (!this.check('<')) return false;
      this.consume();
      let depth = 1;
      while (depth > 0 && this.lookahead.type !== 'eof') {
        const token = this.consume();
        if (token.value === '<') depth += 1;
        else if (token.value === '>') depth -= 1;
        else if (token.value === '>>') depth -= 2;
      }
      return depth <= 0 && this.check('(');
    } finally {
      this.index = saved;
    }
  }

  /** Distinguish `Type<Args> {}` from a comparison expression. */
  private genericLiteralAhead(): boolean {
    const saved = this.index;
    try {
      if (!this.check('<')) return false;
      this.consume();
      let depth = 1;
      while (depth > 0 && this.lookahead.type !== 'eof') {
        const token = this.consume();
        if (token.value === '<') depth += 1;
        else if (token.value === '>') depth -= 1;
        else if (token.value === '>>') depth -= 2;
      }
      return depth <= 0 && this.check('{');
    } finally {
      this.index = saved;
    }
  }
}

export function parseCrow(
  content: string,
  maxDiagnostics = 200,
): ParseResult {
  const parser = new Parser(maxDiagnostics);
  return parser.parse(content, maxDiagnostics);
}
