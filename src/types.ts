// Crow type model and compatibility rules for editor-side checking.
//
// Faithful TypeScript port of the compiler's `typing.py` (type tags), so the
// editor flags exactly the datatype mismatches that `crowc` rejects:
//
// - Integer types carry SIGNED and SIZE; only the magnitude bits
//   (`value_bits()`) decide integer-to-integer storability.
// - Float types carry PRECISION (24 for f32, 53 for f64); an integer wider
//   than the precision is not stored exactly and is therefore rejected.
// - `same_type()` unwraps typedefs and compares structurally (arrays by
//   length + element, pointers by pointee, structs by C name).
// - `can_store()` implements the compiler's exact compatibility matrix,
//   including the `str` / `*char` / `*void` pointer rules.
// - Per the `can_store()` docstring, literals that fit a narrower type and
//   `null` are adapted to the destination type before the check — the
//   editor performs that adaptation for literal expressions.
//
// Sizes and alignments assume a typical 64-bit target: 8-byte pointers,
// 1-byte bool, IEEE 754 float/double, natural alignment.

import { TypeNode } from './ast';

// ---------------------------------------------------------------------------
// Scalar type tables (from typing.py)
// ---------------------------------------------------------------------------

export const POINTER_SIZE = 8;
export const SIZE_T_SIZE = 8;
export const BOOL_SIZE = 1;

export interface IntInfo {
  name: string;
  /** SIZE in bytes */
  size: number;
  signed: boolean;
  /** Bits that hold the magnitude, without the sign bit. */
  valueBits: number;
}

// IntegerType: bits = SIZE * 8, value_bits = SIZE * 8 - (1 if signed else 0)
export const INT_TYPES: Record<string, IntInfo> = {
  i8: { name: 'i8', size: 1, signed: true, valueBits: 7 },
  i16: { name: 'i16', size: 2, signed: true, valueBits: 15 },
  i32: { name: 'i32', size: 4, signed: true, valueBits: 31 },
  i64: { name: 'i64', size: 8, signed: true, valueBits: 63 },
  u8: { name: 'u8', size: 1, signed: false, valueBits: 8 },
  u16: { name: 'u16', size: 2, signed: false, valueBits: 16 },
  u32: { name: 'u32', size: 4, signed: false, valueBits: 32 },
  u64: { name: 'u64', size: 8, signed: false, valueBits: 64 },
  usize: { name: 'usize', size: SIZE_T_SIZE, signed: false, valueBits: SIZE_T_SIZE * 8 },
};

// FloatType.PRECISION: integers with up to this many magnitude bits are
// stored exactly. f32 -> 24, f64 -> 53.
export const FLOAT_TYPES: Record<string, { name: string; size: number; precision: number }> = {
  f32: { name: 'f32', size: 4, precision: 24 },
  f64: { name: 'f64', size: 8, precision: 53 },
};

/** Inclusive [min, max] of an integer type; null when the name is unknown. */
export function intRange(name: string): [bigint, bigint] | null {
  const info = INT_TYPES[name];
  if (!info) return null;
  const bits = BigInt(info.size * 8);
  if (info.signed) {
    const half = 1n << (bits - 1n);
    return [-half, half - 1n];
  }
  return [0n, (1n << bits) - 1n];
}

// ---------------------------------------------------------------------------
// CrowType — the editor-side shape used across hover/completion/inlay/etc.
// ---------------------------------------------------------------------------

export type TypeCategory =
  | 'int'
  | 'float'
  | 'bool'
  | 'str'
  | 'char'
  | 'void'
  | 'null'
  | 'pointer'
  | 'array'
  | 'named'
  | 'generic'
  | 'result'
  | 'unknown';

export interface CrowType {
  category: TypeCategory;
  /** concrete primitive name (i32, f64, ...) or base name for named types */
  name?: string;
  /** pointer depth */
  depth?: number;
  /** pointer / array / result inner type */
  inner?: CrowType;
  /** Type arguments for a generic struct. */
  genericArgs?: CrowType[];
  /** Element types when this is an array literal. */
  arrayItems?: CrowType[];
  /** array length when known (fixed-size arrays have value semantics) */
  length?: number;
  /** true when the expression is a literal: it adapts to the target type */
  isLiteral?: boolean;
  /** A valid single-quoted ASCII character literal. */
  isCharLiteral?: boolean;
  /** numeric value of an integer literal, when parseable */
  literalValue?: bigint;
}

export const UNKNOWN: CrowType = { category: 'unknown' };

export function typeFromNode(node: TypeNode): CrowType {
  switch (node.kind) {
    case 'primitive':
      return primitiveFromName(node.name);
    case 'named':
      return {
        category: node.genericArgs ? 'generic' : 'named',
        name: node.path.join('.'),
        genericArgs: node.genericArgs?.map(typeFromNode),
      };
    case 'pointer':
      return { category: 'pointer', depth: node.depth, inner: typeFromNode(node.inner) };
    case 'array': {
      const inner = typeFromNode(node.inner);
      const length = arrayLength(node);
      return { category: 'array', inner, length };
    }
    case 'result':
      return { category: 'result', inner: typeFromNode(node.inner) };
  }
}

/** Fixed array size when written as a plain integer literal, else undefined. */
function arrayLength(node: Extract<TypeNode, { kind: 'array' }>): number | undefined {
  const size = node.size;
  if (size && size.expr === 'literal' && size.literalKind === 'int') {
    const value = parseIntLiteral(size.value);
    return typeof value === 'bigint' && value >= 0n && value <= BigInt(Number.MAX_SAFE_INTEGER)
      ? Number(value)
      : undefined;
  }
  return undefined;
}

export function primitiveFromName(name: string): CrowType {
  if (name in INT_TYPES) return { category: 'int', name };
  if (name in FLOAT_TYPES) return { category: 'float', name };
  if (name === 'bool') return { category: 'bool', name };
  if (name === 'str') return { category: 'str', name };
  if (name === 'char') return { category: 'char', name };
  if (name === 'void') return { category: 'void', name };
  return { category: 'unknown' };
}

/** C's integer promotions and usual arithmetic conversions. */
export function commonNumericType(left: CrowType, right: CrowType): CrowType {
  if (left.category === 'float' || right.category === 'float') {
    return primitiveFromName(
      left.name === 'f64' || right.name === 'f64' ? 'f64' : 'f32',
    );
  }
  if (left.category !== 'int' || right.category !== 'int') return UNKNOWN;

  const leftInfo = INT_TYPES[left.name ?? ''];
  const rightInfo = INT_TYPES[right.name ?? ''];
  if (!leftInfo || !rightInfo) return UNKNOWN;
  const leftName = leftInfo.size < 4 ? 'i32' : leftInfo.name;
  const rightName = rightInfo.size < 4 ? 'i32' : rightInfo.name;
  const promotedLeft = INT_TYPES[leftName];
  const promotedRight = INT_TYPES[rightName];

  if (promotedLeft.signed === promotedRight.signed) {
    return primitiveFromName(
      promotedLeft.valueBits >= promotedRight.valueBits ? leftName : rightName,
    );
  }
  const unsignedName = promotedLeft.signed ? rightName : leftName;
  const signedName = promotedLeft.signed ? leftName : rightName;
  const unsigned = INT_TYPES[unsignedName];
  const signed = INT_TYPES[signedName];
  return primitiveFromName(
    unsigned.valueBits >= signed.valueBits ? unsignedName : signedName,
  );
}

export function typeToString(type: CrowType): string {
  switch (type.category) {
    case 'int':
    case 'float':
    case 'bool':
    case 'str':
    case 'char':
    case 'void':
      return type.name ?? type.category;
    case 'null':
      return 'null';
    case 'unknown':
      return '<unknown>';
    case 'pointer': {
      const depth = type.depth ?? 1;
      return '*'.repeat(depth) + typeToString(type.inner ?? UNKNOWN);
    }
    case 'array':
      return `${type.length !== undefined ? `[${type.length}]` : '[]'}${typeToString(type.inner ?? UNKNOWN)}`;
    case 'named':
      return type.name ?? '<named>';
    case 'generic':
      return `${type.name ?? '<named>'}${
        type.genericArgs ? `<${type.genericArgs.map(typeToString).join(', ')}>` : ''
      }`;
    case 'result':
      return `!${typeToString(type.inner ?? UNKNOWN)}`;
  }
}

// ---------------------------------------------------------------------------
// same_type — port of typing.py:same_type
// ---------------------------------------------------------------------------

/**
 * True when both tags describe exactly the same type. Typedefs are unwrapped
 * (the editor resolves named types to their declarations directly). Structs
 * and unions compare by full name, which includes the module in the compiler
 * — so equal local names stay distinct across modules.
 */
export function sameType(left: CrowType, right: CrowType): boolean {
  if (left.category === 'unknown' || right.category === 'unknown') return true;

  if (left.category !== right.category) return false;

  switch (left.category) {
    case 'pointer': {
      if ((left.depth ?? 1) !== (right.depth ?? 1)) return false;
      return sameType(left.inner ?? UNKNOWN, right.inner ?? UNKNOWN);
    }
    case 'array': {
      // Arrays compare by length + element; an unknown length never fails.
      if (left.length !== undefined && right.length !== undefined && left.length !== right.length) {
        return false;
      }
      return sameType(left.inner ?? UNKNOWN, right.inner ?? UNKNOWN);
    }
    case 'result':
      return sameType(left.inner ?? UNKNOWN, right.inner ?? UNKNOWN);
    case 'named':
    case 'generic':
      // Generic arguments contribute to the compiler's specialized C name.
      return (
        left.name === right.name &&
        (left.genericArgs?.length ?? 0) === (right.genericArgs?.length ?? 0) &&
        (left.genericArgs ?? []).every((argument, index) =>
          sameType(argument, right.genericArgs![index]),
        )
      );
    case 'null':
      return true; // null == null
    default:
      return left.name === right.name;
  }
}

// ---------------------------------------------------------------------------
// can_store — port of typing.py:can_store
// ---------------------------------------------------------------------------

function isInt(t: CrowType): boolean {
  return t.category === 'int';
}
function intInfo(t: CrowType): IntInfo | undefined {
  return t.name !== undefined ? INT_TYPES[t.name] : undefined;
}
function floatInfo(t: CrowType) {
  return t.name !== undefined ? FLOAT_TYPES[t.name] : undefined;
}
function isNamedCompound(t: CrowType): boolean {
  // StructType / UnionType / ErrorType / ResultType / typedefs.
  return t.category === 'named' || t.category === 'generic' || t.category === 'result';
}

/**
 * True if every value of `src` can be stored in `dst` without loss.
 *
 * This checks types only. Literals that fit a narrower type, and `null`,
 * must be adapted to the destination type before calling it (the editor
 * does that in `checkAssignability` for literal expressions).
 */
export function canStore(dst: CrowType, src: CrowType): boolean {
  if (dst.category === 'unknown' || src.category === 'unknown') return true;
  if (dst.category === 'null' || src.category === 'null') return true;

  if (dst.category === 'void' || src.category === 'void') {
    return false; // there is no value to store
  }

  // IntegerType
  if (isInt(dst)) {
    if (!isInt(src)) return false;
    const d = intInfo(dst)!;
    const s = intInfo(src)!;
    if (s.signed && !d.signed) return false; // negative values would be lost
    return s.valueBits <= d.valueBits;
  }

  // FloatType
  if (dst.category === 'float') {
    const d = floatInfo(dst)!;
    if (src.category === 'float') {
      const s = floatInfo(src)!;
      return s.size <= d.size;
    }
    if (isInt(src)) {
      const s = intInfo(src)!;
      return s.valueBits <= d.precision;
    }
    return false;
  }

  // Str
  if (dst.category === 'str') {
    if (src.category === 'str') return true;
    if (src.category === 'pointer') {
      const el = src.inner ?? UNKNOWN;
      return el.category === 'void' || el.category === 'char';
    }
    return false;
  }

  // PointerType
  if (dst.category === 'pointer') {
    const dstEl = dst.inner ?? UNKNOWN;
    // `*void` accepts any pointer, including a `str`.
    if (dstEl.category === 'void') {
      return src.category === 'pointer' || src.category === 'str';
    }
    if (src.category === 'str' && dstEl.category === 'char') return true;
    // C accepts a `void*` wherever an object pointer is expected.
    if (src.category === 'pointer' && (src.inner ?? UNKNOWN).category === 'void') {
      return (
        dstEl.category === 'int' ||
        dstEl.category === 'char' ||
        isNamedCompound(dstEl)
      );
    }
    // Pointees must match exactly: widening them would misread memory.
    return src.category === 'pointer' && sameType(dst, src);
  }

  // Bool, char, arrays, structs, unions, results: exact match only.
  return sameType(dst, src);
}

// ---------------------------------------------------------------------------
// can_cast — port of typetag.py:can_cast
// ---------------------------------------------------------------------------

function isArithmeticOperand(t: CrowType): boolean {
  // IntegerType, FloatType, Bool, Char.
  return t.category === 'int' || t.category === 'float' || t.category === 'bool' || t.category === 'char';
}
function isIntegralOperand(t: CrowType): boolean {
  // IntegerType, Bool, Char.
  return t.category === 'int' || t.category === 'bool' || t.category === 'char';
}
function isPointerOperand(t: CrowType): boolean {
  // PointerType or Str (a str is a `char*`).
  return t.category === 'pointer' || t.category === 'str';
}

/**
 * Whether an explicit `expr as Type` cast between these types is supported:
 * arithmetic ↔ arithmetic, pointer ↔ pointer, pointer ↔ integral, and
 * integral ↔ pointer.
 */
export function canCast(source: CrowType, target: CrowType): boolean {
  if (source.category === 'unknown' || target.category === 'unknown') return true;
  const sourceArithmetic = isArithmeticOperand(source);
  const targetArithmetic = isArithmeticOperand(target);
  const sourceIntegral = isIntegralOperand(source);
  const targetIntegral = isIntegralOperand(target);
  const sourcePointer = isPointerOperand(source);
  const targetPointer = isPointerOperand(target);

  return (
    (sourceArithmetic && targetArithmetic) ||
    (sourcePointer && targetPointer) ||
    (sourcePointer && targetIntegral) ||
    (sourceIntegral && targetPointer)
  );
}

// ---------------------------------------------------------------------------
// checkAssignability — editor entry point
// ---------------------------------------------------------------------------

/** Parse an integer literal token (decimal, 0x/0b/0o, underscores). */
export function parseIntLiteral(text: string): bigint | undefined {
  const cleaned = text.replace(/_/g, '').toLowerCase();
  try {
    if (/^0[0-9]+$/.test(cleaned) && /[1-9]/.test(cleaned)) return undefined;
    if (/^0x[0-9a-f]+$/.test(cleaned)) return BigInt(cleaned);
    if (/^0b[01]+$/.test(cleaned)) return BigInt(cleaned);
    if (/^0o[0-7]+$/.test(cleaned)) return BigInt(cleaned);
    if (/^-?\d+$/.test(cleaned)) return BigInt(cleaned);
  } catch {
    return undefined;
  }
  return undefined;
}

/** Match the compiler's single-quoted, one-ASCII-character adaptation. */
export function isAsciiCharLiteral(value: string, quote: string | undefined): boolean {
  if (quote !== "'") return false;
  const escapes: Record<string, string> = {
    n: '\n',
    t: '\t',
    r: '\r',
    v: '\v',
    f: '\f',
    '0': '\0',
    '\\': '\\',
    "'": "'",
    '"': '"',
  };
  let decoded = '';
  for (let index = 0; index < value.length; index++) {
    if (value[index] !== '\\') {
      decoded += value[index];
      continue;
    }
    const escape = value[++index];
    if (escape === 'u' || escape === 'U') {
      const length = escape === 'u' ? 4 : 8;
      const codePoint = Number.parseInt(value.slice(index + 1, index + 1 + length), 16);
      if (!Number.isFinite(codePoint) || codePoint > 0x10ffff) return false;
      decoded += String.fromCodePoint(codePoint);
      index += length;
      continue;
    }
    const replacement = escapes[escape];
    if (replacement === undefined) return false;
    decoded += replacement;
  }
  return Array.from(decoded).length === 1 && decoded.charCodeAt(0) <= 0x7f;
}

/** Match the compiler's default integer literal type selection. */
export function integerLiteralType(value: bigint | undefined): string | undefined {
  if (value === undefined) return undefined;
  if (value < 2n ** 31n) return 'i32';
  if (value < 2n ** 63n) return 'i64';
  if (value < 2n ** 64n) return 'u64';
  return undefined;
}

/**
 * Check whether a value of type `actual` can be assigned to a target of type
 * `declared`. Returns an error message, or null when compatible/unknown.
 *
 * Literal adaptation happens here, mirroring the can_store() docstring:
 * "Literals that fit a narrower type, and null, must be adapted to the
 * destination type before calling it."
 */
export function checkAssignability(
  declared: CrowType,
  actual: CrowType,
  options: { allowResultWrap?: boolean } = {},
): string | null {
  if (declared.category === 'unknown' || actual.category === 'unknown') return null;
  if (declared.category === 'null') return null;

  if (declared.category === 'result' && sameType(declared, actual)) return null;
  const target =
    declared.category === 'result' && options.allowResultWrap
      ? (declared.inner ?? UNKNOWN)
      : declared;
  if (target.category === 'unknown') return null;

  if (target.category === 'array' && actual.category === 'array' && actual.isLiteral) {
    if (
      target.length !== undefined &&
      actual.length !== undefined &&
      actual.length > target.length
    ) {
      return `too many items for '${typeToString(target)}': got ${actual.length}`;
    }
    for (const item of actual.arrayItems ?? []) {
      const error = checkAssignability(target.inner ?? UNKNOWN, item);
      if (error) return error;
    }
    return null;
  }

  // -- literal adaptation ---------------------------------------------------
  if (actual.isLiteral || actual.category === 'null') {
    const litErr = checkLiteral(target, actual);
    if (litErr) return litErr;
    return null;
  }

  // -- typed values: the compiler's can_store() -----------------------------
  if (canStore(target, actual)) return null;

  const why = rejectionReason(target, actual);
  return `type mismatch: ${why} '${typeName(actual)}' cannot be assigned to '${typeName(target)}'`;
}

function checkLiteral(target: CrowType, actual: CrowType): string | null {
  const mismatch = () =>
    `type mismatch: '${typeName(actual)}' cannot be assigned to '${typeName(target)}'`;

  switch (actual.category) {
    case 'null':
      // The compiler represents null as a void pointer.
      if (target.category === 'pointer' || target.category === 'str') {
        return null;
      }
      return mismatch();

    case 'int':
      // Integer literals adapt to integer targets; float storage uses the
      // literal's compiler-selected integer type.
      if (isInt(target)) {
        if (actual.literalValue !== undefined) {
          const range = intRange(target.name ?? '');
          if (range && (actual.literalValue < range[0] || actual.literalValue > range[1])) {
            return `type mismatch: integer literal ${actual.literalValue} does not fit in '${typeName(target)}'`;
          }
        }
        return null;
      }
      if (
        target.category === 'float' &&
        actual.name !== undefined &&
        canStore(target, { category: 'int', name: actual.name })
      ) {
        return null;
      }
      return mismatch();

    case 'float':
      if (target.category === 'float') return null; // adapted to the float type
      return mismatch();

    case 'str':
      // A string literal is a `str` value: same rules as can_store(Str, ...).
      if (target.category === 'str') return null;
      if (target.category === 'char' && actual.isCharLiteral) return null;
      if (target.category === 'pointer') {
        const el = target.inner ?? UNKNOWN;
        if (el.category === 'char' || el.category === 'void') return null;
      }
      return mismatch();

    case 'bool':
      if (target.category === 'bool') return null;
      return mismatch();

    default:
      return null; // unmodelled literal kinds stay silent
  }
}

/** Human-readable reason for a can_store rejection (crowc-style). */
function rejectionReason(target: CrowType, actual: CrowType): string {
  if (isInt(target) && isInt(actual)) {
    const d = intInfo(target)!;
    const s = intInfo(actual)!;
    if (s.signed && !d.signed) return 'signed value would be lost in';
    if (s.valueBits > d.valueBits) return 'value would be truncated in';
  }
  if (target.category === 'float' && isInt(actual)) {
    const s = intInfo(actual)!;
    const d = floatInfo(target)!;
    if (s.valueBits > d.precision) return 'integer value is not stored exactly in';
  }
  if (target.category === 'pointer' && actual.category === 'pointer') {
    return 'pointer pointee mismatch between';
  }
  return 'cannot assign';
}

function typeName(type: CrowType): string {
  return typeToString(type);
}
