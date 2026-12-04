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
export function intRange(name: string): [number, number] | null {
  const info = INT_TYPES[name];
  if (!info) return null;
  if (info.signed) {
    const half = 2 ** (info.size * 8 - 1);
    return [-half, half - 1];
  }
  return [0, 2 ** (info.size * 8) - 1];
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
  /** array length when known (fixed-size arrays have value semantics) */
  length?: number;
  /** true when the expression is a literal: it adapts to the target type */
  isLiteral?: boolean;
  /** numeric value of an integer literal, when parseable */
  literalValue?: number;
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
    return typeof value === 'number' ? value : undefined;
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
      return type.name ?? '<named>';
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
      // Full dotted name stands in for the compiler's module-prefixed C name.
      return left.name === right.name;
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

export interface TypeCheckOptions {
  defaultIntType: string;
  defaultFloatType: string;
}

/** Parse an integer literal token (decimal, 0x/0b/0o, underscores). */
export function parseIntLiteral(text: string): number | undefined {
  const cleaned = text.replace(/_/g, '').toLowerCase();
  try {
    if (cleaned.startsWith('0x')) return parseInt(cleaned.slice(2), 16);
    if (cleaned.startsWith('0b')) return parseInt(cleaned.slice(2), 2);
    if (cleaned.startsWith('0o')) return parseInt(cleaned.slice(2), 8);
    if (/^-?\d+$/.test(cleaned)) return parseInt(cleaned, 10);
  } catch {
    /* fall through */
  }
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
  options: TypeCheckOptions,
): string | null {
  if (declared.category === 'unknown' || actual.category === 'unknown') return null;
  if (declared.category === 'null') return null;

  // Result types accept their inner value: the compiler wraps implicitly.
  const target = declared.category === 'result' ? (declared.inner ?? UNKNOWN) : declared;
  if (target.category === 'unknown') return null;

  // -- literal adaptation ---------------------------------------------------
  if (actual.isLiteral || actual.category === 'null') {
    const litErr = checkLiteral(target, actual, options);
    if (litErr) return litErr;
    return null;
  }

  // -- typed values: the compiler's can_store() -----------------------------
  if (canStore(target, actual)) return null;

  const why = rejectionReason(target, actual);
  return `type mismatch: ${why} '${typeName(actual, options)}' cannot be assigned to '${typeName(target, options)}'`;
}

function checkLiteral(target: CrowType, actual: CrowType, options: TypeCheckOptions): string | null {
  const mismatch = (what: string) =>
    `type mismatch: ${what} '${typeName(actual, options)}' cannot be assigned to '${typeName(target, options)}'`;

  switch (actual.category) {
    case 'null':
      // null adapts to pointer-like destinations only.
      if (
        target.category === 'pointer' ||
        target.category === 'str' ||
        isNamedCompound(target)
      ) {
        return null;
      }
      return mismatch('null cannot be assigned to');

    case 'int':
      // An integer literal adapts to any numeric destination it fits.
      if (isInt(target)) {
        if (actual.literalValue !== undefined) {
          const range = intRange(target.name ?? '');
          if (range && (actual.literalValue < range[0] || actual.literalValue > range[1])) {
            return `type mismatch: integer literal ${actual.literalValue} does not fit in '${typeName(target, options)}'`;
          }
        }
        return null;
      }
      if (target.category === 'float') return null; // adapted, then stored
      if (target.category === 'char') return null; // adapted to char
      return mismatch('integer literal cannot be assigned to');

    case 'float':
      if (target.category === 'float') return null; // adapted to the float type
      return mismatch('float literal cannot be assigned to');

    case 'str':
      // A string literal is a `str` value: same rules as can_store(Str, ...).
      if (target.category === 'str') return null;
      if (target.category === 'pointer') {
        const el = target.inner ?? UNKNOWN;
        if (el.category === 'char' || el.category === 'void') return null;
      }
      return mismatch("string literal cannot be assigned to");

    case 'bool':
      if (target.category === 'bool') return null;
      return mismatch('boolean literal cannot be assigned to');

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

function typeName(type: CrowType, options: TypeCheckOptions): string {
  if (type.category === 'int' && type.name === undefined) return options.defaultIntType;
  if (type.category === 'float' && type.name === undefined) return options.defaultFloatType;
  return typeToString(type);
}
