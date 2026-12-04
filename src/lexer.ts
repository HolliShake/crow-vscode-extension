// Crow tokenizer.
// Faithful port of the scanner in compiler/parser.py (tokenizer section):
// maximal-munch operators, radix integer literals, float literals with
// exponents and '_' separators, strings with escape validation, and
// // line comments plus /* block comments */.

import { CrowComment, CrowDiagnostic, CrowPos } from './ast';

export type TokenType = 'idn' | 'key' | 'str' | 'int' | 'num' | 'sym' | 'eof';

export interface Token {
  type: TokenType;
  value: string;
  start: CrowPos;
  end: CrowPos;
}

// compiler/keyword.py
export const KEYWORD = {
  INITIALIZER: 'initializer',
  DYNAMIC: 'dynamic',
  INCLUDE: 'include',
  IMPORT: 'import',
  AS: 'as',
  STRUCT: 'struct',
  UNION: 'union',
  FN: 'fn',
  PUB: 'pub',
  VAR: 'var',
  LET: 'let',
  CONST: 'const',
  IF: 'if',
  ELSE: 'else',
  SWITCH: 'switch',
  CASE: 'case',
  DEFAULT: 'default',
  FOR: 'for',
  WHILE: 'while',
  DO: 'do',
  CONTINUE: 'continue',
  BREAK: 'break',
  RETURN: 'return',
  TRUE: 'true',
  FALSE: 'false',
  NULL: 'null',
  NEW: 'new',
  SIZEOF: 'sizeof',
  I8: 'i8',
  I16: 'i16',
  I32: 'i32',
  I64: 'i64',
  U8: 'u8',
  U16: 'u16',
  U32: 'u32',
  U64: 'u64',
  USIZE: 'usize',
  F32: 'f32',
  F64: 'f64',
  BOOL: 'bool',
  CHAR: 'char',
  STR: 'str',
  VOID: 'void',
} as const;

export const KEYWORDS: ReadonlySet<string> = new Set(Object.values(KEYWORD));

export const PRIMITIVE_TYPES: ReadonlySet<string> = new Set([
  KEYWORD.I8, KEYWORD.I16, KEYWORD.I32, KEYWORD.I64,
  KEYWORD.U8, KEYWORD.U16, KEYWORD.U32, KEYWORD.U64, KEYWORD.USIZE,
  KEYWORD.F32, KEYWORD.F64, KEYWORD.BOOL, KEYWORD.CHAR, KEYWORD.STR, KEYWORD.VOID,
]);

// Longest operators first so that maximal munch works. (parser.py _OPERATORS)
const OPERATORS: readonly string[] = [
  '...', '<<=', '>>=', '==', '!=', '<=', '>=',
  '&&', '||', '->', '=>', '+=',
  '-=', '*=', '/=', '%=', '&=', '|=',
  '^=', '<<', '>>', '++', '--', '+',
  '-', '*', '/', '%', '=', '<',
  '>', '!', '&', '|', '^', '~',
  '.', ',', ';', ':', '?', '(',
  ')', '[', ']', '{', '}',
];

const OPERATOR_SET = new Set(OPERATORS);
const MAX_OPERATOR_LENGTH = Math.max(...OPERATORS.map((op) => op.length));

const ESCAPES = new Set(['n', 't', 'r', 'v', 'f', '0', '\\', "'", '"']);
const HEX_DIGITS = new Set('0123456789abcdefABCDEF');

const WHITESPACE_RUN = /[ \t\r\n\f\v]+/y;
const DIGIT_RUN = /[0-9_]*/y;
const RADIX_RUNS: Record<string, RegExp> = {
  x: /[0-9a-fA-F_]*/y,
  b: /[01_]*/y,
  o: /[0-7_]*/y,
};
const STRING_RUNS: Record<string, RegExp> = {
  '"': /[^"\\\n]*/y,
  "'": /[^'\\\n]*/y,
};

const IDENT_START = /[A-Za-z_\p{ID_Start}]/u;
const IDENT_PART = /[A-Za-z0-9_\p{ID_Continue}]/u;

export interface LexResult {
  tokens: Token[];
  comments: CrowComment[];
  errors: CrowDiagnostic[];
}

export function isKeyword(value: string): boolean {
  return KEYWORDS.has(value);
}

export function tokenize(content: string): LexResult {
  const tokens: Token[] = [];
  const comments: CrowComment[] = [];
  const errors: CrowDiagnostic[] = [];

  let index = 0;
  let line = 0;
  let column = 0;
  const length = content.length;

  const error = (message: string, errLine: number, errCol: number): void => {
    errors.push({
      message,
      line: errLine,
      column: errCol,
      endLine: line,
      endColumn: column,
      severity: 'error',
      source: 'crowc',
    });
  };

  const mark = (): CrowPos => ({ line, column });

  const peek = (offset = 0): string => {
    const i = index + offset;
    return i < length ? content[i] : '';
  };

  const runeAt = (at: number): string => {
    const codePoint = content.codePointAt(at);
    return codePoint === undefined ? '' : String.fromCodePoint(codePoint);
  };

  const isIdentifierStartAt = (at: number): boolean => IDENT_START.test(runeAt(at));
  const isIdentifierPartAt = (at: number): boolean => IDENT_PART.test(runeAt(at));

  const advance = (): string => {
    const rune = runeAt(index);
    index += rune.length;
    if (rune === '\n') {
      line += 1;
      column = 0;
    } else {
      column += rune.length;
    }
    return rune;
  };

  const advanceTo = (end: number): void => {
    if (end <= index) return;
    const segment = content.slice(index, end);
    const newlines = countNewlines(segment);
    if (newlines > 0) {
      line += newlines;
      column = segment.length - segment.lastIndexOf('\n') - 1;
    } else {
      column += segment.length;
    }
    index = end;
  };

  const skipTrivia = (): void => {
    while (index < length) {
      WHITESPACE_RUN.lastIndex = index;
      const ws = WHITESPACE_RUN.exec(content);
      if (ws !== null && ws.index === index) {
        advanceTo(ws.index + ws[0].length);
        continue;
      }
      if (content[index] !== '/') break;

      const following = peek(1);
      if (following === '/') {
        const start = mark();
        const end = content.indexOf('\n', index);
        const textEnd = end < 0 ? length : end;
        comments.push({ text: content.slice(index, textEnd), isBlock: false, startLine: start.line, endLine: line });
        advanceTo(textEnd);
      } else if (following === '*') {
        const start = mark();
        const startIndex = index;
        const end = content.indexOf('*/', index + 2);
        if (end < 0) {
          error('unterminated block comment', start.line, start.column);
          comments.push({
            text: content.slice(startIndex, length),
            isBlock: true,
            startLine: start.line,
            endLine: line,
          });
          advanceTo(length);
        } else {
          advanceTo(end + 2);
          comments.push({
            text: content.slice(startIndex, end + 2),
            isBlock: true,
            startLine: start.line,
            endLine: line,
          });
        }
      } else {
        break;
      }
    }
  };

  const nextIdentifier = (): void => {
    const start = mark();
    const startIndex = index;
    let end = startIndex;
    while (end < length && isIdentifierPartAt(end)) end += runeAt(end).length;
    advanceTo(end);
    const value = content.slice(startIndex, end);
    tokens.push({ type: KEYWORDS.has(value) ? 'key' : 'idn', value, start, end: mark() });
  };

  const scanDigits = (): void => {
    DIGIT_RUN.lastIndex = index;
    const match = DIGIT_RUN.exec(content);
    if (match !== null && match.index === index) {
      advanceTo(index + match[0].length);
    }
  };

  const nextNumber = (): void => {
    const start = mark();
    const startIndex = index;
    let isFloat = false;

    const prefix = peek(1).toLowerCase();
    if (peek() === '0' && prefix in RADIX_RUNS) {
      advanceTo(index + 2);
      const digitsStart = index;
      const run = RADIX_RUNS[prefix];
      run.lastIndex = digitsStart;
      const match = run.exec(content);
      if (match !== null && match.index === digitsStart) {
        advanceTo(digitsStart + match[0].length);
      }
      if (!content.slice(digitsStart, index).replace(/_/g, '')) {
        error(`missing digits after '${content.slice(startIndex, digitsStart)}' prefix`, start.line, start.column);
      }
    } else {
      scanDigits();
      if (peek() === '.' && isNumeric(peek(1))) {
        isFloat = true;
        advance();
        scanDigits();
      }
      if (peek() === 'e' || peek() === 'E') {
        const sign = peek(1) === '+' || peek(1) === '-' ? 1 : 0;
        if (isNumeric(peek(1 + sign))) {
          isFloat = true;
          advanceTo(index + 1 + sign);
          scanDigits();
        }
      }
    }

    // `12abc` or `0x1g` is malformed, not two adjacent tokens.
    if (isIdentifierPartAt(index)) {
      const badStart = index;
      let end = index;
      while (end < length && IDENT_PART.test(content[end])) end += 1;
      advanceTo(end);
      error(`invalid numeric literal '${content.slice(startIndex, end)}'`, start.line, start.column);
      void badStart;
    }

    const value = content.slice(startIndex, index);
    if (value.endsWith('_')) {
      error('numeric literal cannot end with an underscore', start.line, start.column);
    }
    tokens.push({ type: isFloat ? 'num' : 'int', value, start, end: mark() });
  };

  const nextString = (): void => {
    const start = mark();
    const startIndex = index;
    const quote = advance();
    const plainRun = STRING_RUNS[quote];
    let terminated = false;

    while (index < length) {
      plainRun.lastIndex = index;
      const run = plainRun.exec(content);
      if (run !== null && run.index === index) {
        advanceTo(index + run[0].length);
      }
      if (index >= length) break;

      const rune = content[index];
      if (rune === '\\') {
        const escapePos = mark();
        advance();
        if (index >= length || content[index] === '\n') break; // unterminated
        const escaped = advance();
        if (escaped === 'u' || escaped === 'U') {
          const digits = escaped === 'u' ? 4 : 8;
          let codepoint = 0;
          let ok = true;
          for (let i = 0; i < digits; i++) {
            const digit = peek();
            if (!HEX_DIGITS.has(digit)) {
              error(
                `invalid unicode escape sequence, expected ${digits} hexadecimal digits`,
                escapePos.line,
                escapePos.column,
              );
              ok = false;
              break;
            }
            codepoint = codepoint * 16 + parseInt(digit, 16);
            advance();
          }
          if (ok && (codepoint > 0x10ffff || (codepoint >= 0xd800 && codepoint <= 0xdfff))) {
            error('unicode escape is not a valid unicode scalar value', escapePos.line, escapePos.column);
          }
        } else if (!ESCAPES.has(escaped)) {
          error(`invalid escape sequence '\\${escaped}'`, escapePos.line, escapePos.column);
        }
      } else if (rune === quote) {
        advance();
        terminated = true;
        break;
      } else {
        break; // newline: strings may not span lines
      }
    }

    if (!terminated) {
      error('unterminated string literal', start.line, start.column);
    }
    tokens.push({ type: 'str', value: content.slice(startIndex, index), start, end: mark() });
  };

  const nextOperator = (): void => {
    const start = mark();
    let matched = false;
    for (let size = Math.min(MAX_OPERATOR_LENGTH, length - index); size > 0; size--) {
      const op = content.slice(index, index + size);
      if (OPERATOR_SET.has(op)) {
        advanceTo(index + size);
        tokens.push({ type: 'sym', value: op, start, end: mark() });
        matched = true;
        break;
      }
    }
    if (!matched) {
      const rune = runeAt(index);
      error(`unexpected character ${JSON.stringify(rune)}`, start.line, start.column);
      advance();
    }
  };

  while (index < length) {
    skipTrivia();
    if (index >= length) break;
    const rune = content[index];
    if (isIdentifierStartAt(index)) {
      nextIdentifier();
    } else if (isNumeric(rune)) {
      nextNumber();
    } else if (rune === '"' || rune === "'") {
      nextString();
    } else {
      nextOperator();
    }
  }

  tokens.push({ type: 'eof', value: '', start: mark(), end: mark() });
  return { tokens, comments, errors };
}

function isNumeric(rune: string): boolean {
  return rune.length === 1 && rune >= '0' && rune <= '9';
}

function countNewlines(segment: string): number {
  let count = 0;
  for (const ch of segment) {
    if (ch === '\n') count += 1;
  }
  return count;
}
