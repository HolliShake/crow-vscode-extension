# Crow Language Support for VS Code

Language support for the [Crow](https://crow-lang.dev) programming language (the `crowc` compiler), built directly from the compiler's own `parser.py` / `keyword.py` / `ast.py` logic, ported to TypeScript — no Python or external server needed at runtime.

## Features

1. **Inline suggestions** — inlay parameter-name hints at call sites:
   ```crow
   add(a: 1, b: 2)   // `a:` and `b:` shown inline
   ```
2. **Auto completion** — context-aware:
   - keywords & snippets at top level vs. inside function bodies
   - scope symbols: locals, parameters, globals, functions, structs
   - struct fields & methods after `.`
   - builtin types after `:`, `*`, `<`, `[` and after `new`
3. **Type hints** — inlay hints show a literal's natural type when it differs from the declared type (`var x: f64 = 10` shows `: i32` on the `10`), and hover always shows declared types.
4. **Datatype mismatch detection** — flags assignments and call arguments whose types clearly clash (e.g. `var x: i32 = "text"`), using crowc-style error messages. Cast expressions (`expr as Type`) are validated against the compiler's `can_cast` matrix: arithmetic ↔ arithmetic, pointer ↔ pointer, pointer ↔ integral — anything else (e.g. `f as Point`) reports `invalid cast from ... to ...`. The compatibility rules are a faithful port of the compiler's `typing.py`:
   - integers: signed→unsigned is rejected, and any assignment that would truncate magnitude bits is rejected (`i64` → `i32` errors, `i32` → `i64` is fine, `u8` → `i8` errors);
   - floats: an integer wider than the float's precision (24 bits for `f32`, 53 for `f64`) is rejected because it is not stored exactly;
   - pointers: pointees must match exactly; `*void` accepts any pointer; `void*` converts to object pointers; `str` ↔ `*char` are interchangeable;
   - literals and `null` are adapted to the destination type before checking (an integer literal must still fit, e.g. `200` fails for `i8`);
5. **Argument count mismatch detection** — flags calls with the wrong number of arguments, including `at least N` for variadic C prototypes.
6. **More**
   - **Hover documentation**: rich Markdown docs for functions (signature + parameters + return type), structs/unions (fields + methods), variables, primitive types and keywords — with doc comments (`//` lines directly above a declaration, `///` preferred) rendered in the popup.
   - **Signature help** while typing call arguments (`(` and `,` triggers).
   - **Document outline** (functions, structs with fields/methods, unions, variables).
   - **Live diagnostics** with error recovery: a broken file still reports all its errors and keeps providing completions for the intact parts.
   - Syntax highlighting via a TextMate grammar; bracket/comment/auto-indent rules.

## Installation

### From the packaged extension

```bash
code --install-extension crow-lang-support-0.1.4.vsix
```

or in VS Code: *Extensions view → ⋯ → Install from VSIX…*

### From source

```bash
npm install
npm run compile
npx vsce package --no-dependencies --allow-missing-repository
```

Then install the generated `.vsix`, or press `F5` in VS Code to launch a development host.

## Usage

Open any `.rv` file. The extension activates automatically.

| Trigger | Result |
| --- | --- |
| Hover a name | Signature, type and doc-comment popup |
| Type `.` | Fields/methods of the expression's struct type |
| Type `:` after a name | Builtin types + your structs/unions |
| Type `(` in a call | Signature help with active parameter |
| Type any identifier | Keywords, snippets, and in-scope symbols |

## Settings

| Setting | Default | Description |
| --- | --- | --- |
| `crow.defaultIntType` | `i32` | Integer type assumed for integer literals in hints/checks |
| `crow.defaultFloatType` | `f64` | Float type assumed for float literals |
| `crow.maxDiagnostics` | `200` | Cap per file |
| `crow.inlineSuggestions` | `true` | Parameter-name inlay hints |
| `crow.inlineTypeHints` | `true` | Literal-type inlay hints |
| `crow.argumentCountChecks` | `true` | Call arity diagnostics |
| `crow.datatypeMismatchChecks` | `true` | Assignment/argument type diagnostics |

## Notes on fidelity

The parser is a port of `compiler/parser.py`, so the same grammar rules apply:
`fn` / `struct` / `union` / `include` / `import` declarations, generics (`struct Name<T>`), pointer (`*T`), array (`[N]T`) and result (`!T`) types, `if/else`, `switch/case/default`, `for/while/do-while`, struct literals (`Type { field = value }`), `new Type { ... }`, and C prototypes inside `include "h" { ... }` blocks.

One deliberate difference: for editor convenience the extension also accepts `var` declarations inside function bodies (the compiler itself restricts block-level declarations to `let`/`const`).

## Project layout

```
src/
  lexer.ts       tokenizer (port of the scanner in parser.py)
  parser.ts      recursive-descent parser with error recovery
  ast.ts         AST node definitions
  types.ts       type model + assignability checks
  analyzer.ts    symbol table, scopes, type inference, semantic diagnostics
  hover.ts       hover documentation (feature: hover docs)
  completion.ts  auto completion (feature 2)
  inlay.ts       inline suggestions + type hints (features 1 & 3)
  signature.ts   signature help
  symbols.ts     document outline
  diagnostics.ts live diagnostics (features 4 & 5)
  store.ts       per-document analysis cache
  extension.ts   activation & provider wiring
```
