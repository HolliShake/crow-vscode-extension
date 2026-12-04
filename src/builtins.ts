// Documentation for Crow primitive types and keywords, shown in hover popups.

export interface BuiltinDoc {
  signature: string;
  summary: string;
}

export const BUILTIN_FUNCTIONS = {
  error: {
    params: [{ name: 'message', type: 'str' }],
    returnType: 'Error',
    summary: 'Creates an Error value from a message.',
  },
  panic: {
    params: [{ name: 'error', type: 'Error' }],
    returnType: 'void',
    summary: 'Stops the program with an Error value.',
  },
} as const;

export const PRIMITIVE_DOCS: Record<string, BuiltinDoc> = {
  i8: { signature: 'i8', summary: 'Signed 8-bit integer. Range: -128 to 127.' },
  i16: { signature: 'i16', summary: 'Signed 16-bit integer. Range: -32,768 to 32,767.' },
  i32: { signature: 'i32', summary: 'Signed 32-bit integer. Range: -2,147,483,648 to 2,147,483,647.' },
  i64: { signature: 'i64', summary: 'Signed 64-bit integer. Range: about \u00b19.22 \u00d7 10\u00b9\u2078.' },
  u8: { signature: 'u8', summary: 'Unsigned 8-bit integer. Range: 0 to 255.' },
  u16: { signature: 'u16', summary: 'Unsigned 16-bit integer. Range: 0 to 65,535.' },
  u32: { signature: 'u32', summary: 'Unsigned 32-bit integer. Range: 0 to 4,294,967,295.' },
  u64: { signature: 'u64', summary: 'Unsigned 64-bit integer. Range: 0 to about 1.84 \u00d7 10\u00b9\u2079.' },
  usize: { signature: 'usize', summary: 'Unsigned pointer-sized integer. Used for sizes and indices.' },
  f32: { signature: 'f32', summary: '32-bit IEEE-754 floating point number (single precision).' },
  f64: { signature: 'f64', summary: '64-bit IEEE-754 floating point number (double precision).' },
  bool: { signature: 'bool', summary: 'Boolean value: `true` or `false`.' },
  char: { signature: 'char', summary: 'A single character.' },
  str: { signature: 'str', summary: 'A string of characters.' },
  void: { signature: 'void', summary: 'The empty type. Used for functions that return nothing.' },
};

export const KEYWORD_DOCS: Record<string, BuiltinDoc> = {
  pub: { signature: 'pub', summary: 'Marks a declaration as public: visible to other modules and C includes.' },
  fn: { signature: 'fn name(params): Type { ... }', summary: 'Declares a function. Inside a struct body it declares a method.' },
  struct: { signature: 'struct Name { field: Type; ... }', summary: 'Declares a struct type. Supports generics with `struct Name<T> { ... }` and methods with `pub fn ...`.' },
  union: { signature: 'union Name { field: Type; ... }', summary: 'Declares a union type: all fields share the same storage.' },
  var: { signature: 'var name: Type = value;', summary: 'Declares a mutable variable.' },
  let: { signature: 'let name: Type = value;', summary: 'Declares a block-scoped variable.' },
  const: { signature: 'const name: Type = value;', summary: 'Declares a compile-time constant. Also accepted as a type qualifier (`const i32`).' },
  if: { signature: 'if (cond) { ... } else { ... }', summary: 'Conditional statement. The branch may also be an inline block: `if (cond): stmt, ...;`.' },
  else: { signature: 'else { ... }', summary: 'Alternative branch of an `if` statement.' },
  switch: { signature: 'switch (value) { case x: ..., default: ... }', summary: 'Multi-way branch. Each `case` accepts a comma-separated list of values; `default` runs when no case matches.' },
  case: { signature: 'case value: ...', summary: 'One alternative of a `switch` statement.' },
  default: { signature: 'default: ...', summary: 'Fallback case of a `switch` statement. Only one `default` is allowed.' },
  for: { signature: 'for (init; cond; mutation) { ... }', summary: 'Counted loop with initializer, condition and mutation clauses.' },
  while: { signature: 'while (cond) { ... }', summary: 'Loop that repeats while the condition holds.' },
  do: { signature: 'do { ... } while (cond);', summary: 'Loop that runs the body at least once before checking the condition.' },
  continue: { signature: 'continue;', summary: 'Skips to the next iteration of the enclosing loop.' },
  break: { signature: 'break;', summary: 'Exits the enclosing loop or `switch`.' },
  return: { signature: 'return expr;', summary: 'Returns from the enclosing function.' },
  true: { signature: 'true', summary: 'Boolean truth value.' },
  false: { signature: 'false', summary: 'Boolean false value.' },
  null: { signature: 'null', summary: 'Null pointer value. Assignable to any pointer type.' },
  new: { signature: 'new Type { field = value, ... }', summary: 'Allocates and initializes a struct or union instance.' },
  sizeof: { signature: 'sizeof(Type)', summary: 'Returns the size in bytes of the given type (usize).' },
  import: { signature: 'import "module" as alias;', summary: 'Imports a Crow module, optionally bound to a local alias.' },
  include: { signature: 'include "header.h" { prototypes }', summary: 'Includes a C header and declares its prototypes inline.' },
  as: { signature: 'expr as Type  |  import "module" as alias;', summary: 'Explicit cast: converts a value to another type (arithmetic ↔ arithmetic, pointer ↔ pointer, pointer ↔ integral). Also binds an imported module to a local alias.' },
  initializer: { signature: 'initializer', summary: 'Reserved keyword for initializers.' },
  dynamic: { signature: 'dynamic', summary: 'Reserved keyword for struct and union members.' },
};
