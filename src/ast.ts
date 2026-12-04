// AST definitions for the Crow language.
// Mirrors the node shapes produced by the crowc compiler (compiler/ast.py),
// adapted to arrays instead of linked lists for editor tooling.

export interface CrowPos {
  line: number; // 0-based
  column: number; // 0-based UTF-16 code units, matching VS Code/LSP positions
}

/** A declaration name token: `fn <name>`, `var <name>: Type`, etc. */
export interface NameToken {
  value: string;
  start: CrowPos;
  end: CrowPos;
}

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type TypeNode =
  | { kind: 'primitive'; name: string; start: CrowPos; end: CrowPos }
  | { kind: 'named'; path: string[]; genericArgs?: TypeNode[]; start: CrowPos; end: CrowPos }
  | { kind: 'pointer'; depth: number; inner: TypeNode; start: CrowPos; end: CrowPos }
  | { kind: 'array'; size?: Expr; inner: TypeNode; start: CrowPos; end: CrowPos }
  | { kind: 'result'; inner: TypeNode; start: CrowPos; end: CrowPos };

// ---------------------------------------------------------------------------
// Expressions
// ---------------------------------------------------------------------------

export interface NodeRange {
  start: CrowPos;
  end: CrowPos;
}

export type LiteralKind = 'int' | 'float' | 'string' | 'char' | 'bool' | 'null';

export interface LiteralExpr extends NodeRange {
  expr: 'literal';
  literalKind: LiteralKind;
  value: string;
  quote?: string;
}

export interface IdentExpr extends NodeRange {
  expr: 'ident';
  name: string;
}

export interface MemberExpr extends NodeRange {
  expr: 'member';
  obj: Expr;
  name: IdentExpr;
}

export interface IndexExpr extends NodeRange {
  expr: 'index';
  obj: Expr;
  index: Expr;
}

export interface CallExpr extends NodeRange {
  expr: 'call';
  callee: Expr;
  args: Expr[];
}

export interface TernaryExpr extends NodeRange {
  expr: 'ternary';
  cond: Expr;
  whenTrue: Expr;
  whenFalse: Expr;
}

export interface UnaryExpr extends NodeRange {
  expr: 'unary';
  op: string; // ! + - ++ --
  operand: Expr;
}

export interface PostfixExpr extends NodeRange {
  expr: 'postfix';
  op: string; // ++ --
  operand: Expr;
}

export interface BinaryExpr extends NodeRange {
  expr: 'binary';
  op: string;
  isAssign: boolean;
  left: Expr;
  right: Expr;
}

export interface ArrayExpr extends NodeRange {
  expr: 'array';
  elements: Expr[];
}

export interface FieldInitExpr extends NodeRange {
  expr: 'field-init';
  name: NameToken;
  value: Expr;
}

export interface StructLiteralExpr extends NodeRange {
  expr: 'struct-literal';
  typeName: Expr; // IdentExpr or MemberExpr
  typeArguments?: TypeNode[];
  fields: FieldInitExpr[];
}

export interface NewExpr extends NodeRange {
  expr: 'new';
  literal: StructLiteralExpr;
}

export interface ParenExpr extends NodeRange {
  expr: 'paren';
  inner: Expr;
}

export interface SizeofExpr extends NodeRange {
  expr: 'sizeof';
  typeNode: TypeNode;
}

export interface CastExpr extends NodeRange {
  expr: 'cast';
  operand: Expr;
  targetType: TypeNode;
}

export type Expr =
  | LiteralExpr
  | IdentExpr
  | MemberExpr
  | IndexExpr
  | CallExpr
  | TernaryExpr
  | UnaryExpr
  | PostfixExpr
  | BinaryExpr
  | ArrayExpr
  | FieldInitExpr
  | StructLiteralExpr
  | NewExpr
  | ParenExpr
  | SizeofExpr
  | CastExpr;

// ---------------------------------------------------------------------------
// Declarations & statements
// ---------------------------------------------------------------------------

export interface Param extends NodeRange {
  name: NameToken;
  type: TypeNode;
}

export interface VarInit extends NodeRange {
  name: NameToken;
  type: TypeNode;
  value?: Expr;
}

export interface ImportDecl extends NodeRange {
  decl: 'import';
  module: LiteralExpr;
  alias?: NameToken;
}

export interface FnProto extends NodeRange {
  decl: 'fn-proto';
  name: NameToken;
  params: Param[];
  ret: TypeNode;
  variadic: boolean;
  isPublic: boolean;
}

export interface IncludeDecl extends NodeRange {
  decl: 'include';
  file: LiteralExpr;
  protos: (FnProto | VarDecl)[];
}

export interface Field extends NodeRange {
  decl: 'field';
  name: NameToken;
  type: TypeNode;
  isPublic: boolean;
}

export interface FnDecl extends NodeRange {
  decl: 'fn';
  name: NameToken;
  generics: string[];
  params: Param[];
  ret: TypeNode;
  body: Stmt[];
  isPublic: boolean;
  isMethod: boolean;
}

export type StructMember = Field | FnDecl;

export interface StructDecl extends NodeRange {
  decl: 'struct';
  name: NameToken;
  generics: string[];
  members: StructMember[];
  isPublic: boolean;
}

export interface UnionDecl extends NodeRange {
  decl: 'union';
  name: NameToken;
  fields: Field[];
  isPublic: boolean;
}

export type VarKind = 'var' | 'let' | 'const';

export interface VarDecl extends NodeRange {
  decl: 'var';
  varKind: VarKind;
  inits: VarInit[];
  isPublic: boolean;
}

export type TopDecl = ImportDecl | IncludeDecl | FnDecl | StructDecl | UnionDecl | VarDecl | FnProto | Stmt;

// ---------------------------------------------------------------------------
// Statements
// ---------------------------------------------------------------------------

export interface BlockStmt extends NodeRange {
  stmt: 'block';
  stmts: Stmt[];
}

export interface IfStmt extends NodeRange {
  stmt: 'if';
  cond: Expr;
  then: Stmt; // single statement or block
  else?: Stmt;
}

export interface SwitchCase extends NodeRange {
  exprs: Expr[];
  body: Stmt[];
}

export interface SwitchStmt extends NodeRange {
  stmt: 'switch';
  expr: Expr;
  cases: SwitchCase[];
  defaultCase?: Stmt[];
}

export interface ForStmt extends NodeRange {
  stmt: 'for';
  init?: VarDecl | ExprStmt;
  cond?: Expr;
  mutation?: Expr;
  body: Stmt;
}

export interface WhileStmt extends NodeRange {
  stmt: 'while';
  cond: Expr;
  body: Stmt;
}

export interface DoWhileStmt extends NodeRange {
  stmt: 'do-while';
  body: Stmt;
  cond: Expr;
}

export interface ContinueStmt extends NodeRange {
  stmt: 'continue';
}

export interface BreakStmt extends NodeRange {
  stmt: 'break';
}

export interface ReturnStmt extends NodeRange {
  stmt: 'return';
  value?: Expr;
}

export interface EmptyStmt extends NodeRange {
  stmt: 'empty';
}

export interface ExprStmt extends NodeRange {
  stmt: 'expr';
  expr: Expr;
}

export type Stmt =
  | BlockStmt
  | IfStmt
  | SwitchStmt
  | ForStmt
  | WhileStmt
  | DoWhileStmt
  | ContinueStmt
  | BreakStmt
  | ReturnStmt
  | EmptyStmt
  | ExprStmt
  | VarDecl;

export interface Program extends NodeRange {
  decls: TopDecl[];
}

// ---------------------------------------------------------------------------
// Diagnostics & comments
// ---------------------------------------------------------------------------

export type Severity = 'error' | 'warning' | 'info';

export interface CrowDiagnostic {
  message: string;
  line: number; // 0-based
  column: number; // 0-based
  endLine: number;
  endColumn: number;
  severity: Severity;
  source: 'crowc' | 'crow-check';
}

export interface CrowComment {
  text: string;
  isBlock: boolean;
  startLine: number;
  endLine: number;
}
