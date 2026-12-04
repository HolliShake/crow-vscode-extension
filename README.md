<p align="center">
  <img src="crow.png" alt="Crow logo" width="128">
</p>

<h1 align="center">Crow Language Support for VS Code</h1>

<p align="center">
  Language support for the <a href="https://crow-lang.dev">Crow</a> programming language and the <code>crowc</code> compiler.
</p>

Syntax diagnostics come from the compiler's Python language server. TypeScript editor tooling provides completions, hover information, inlay hints, and semantic type diagnostics.

## Features

### Code completion

Context-aware suggestions for keywords, snippets, in-scope symbols, builtin types, and struct fields and methods, including the built-in `free()` method on structs and unions. Member suggestions appear after `.`, or invoke completion manually with `Ctrl+Space`.

### Inlay hints

Parameter-name hints at call sites:

```crow
add(a: 1, b: 2) // Shows parameter names inline
```

Literal type hints show the compiler-selected type when it differs from the declared type. For example, `var x: f64 = 10` shows `: i32` beside `10`; large integers use `i64` or `u64`. Hover information continues to show declared types.

### Diagnostics

- **Datatype mismatches:** Flags incompatible assignments and call arguments with crowc-style messages. Cast expressions (`expr as Type`) follow the compiler's `can_cast` rules: arithmetic-to-arithmetic, pointer-to-pointer, and pointer-to-integral conversions are supported; other casts (such as `f as Point`) are reported as invalid.
  - Signed-to-unsigned integer assignments are rejected, as are assignments that truncate magnitude bits (`i64` to `i32`, `u8` to `i8`). Widening (`i32` to `i64`) is allowed.
  - Integer literal ranges are checked exactly, using arbitrary-precision integers and the compiler's default `i32` / `i64` / `u64` selection.
  - Integers that exceed a float's precision (24 bits for `f32`, 53 for `f64`) are rejected when they cannot be represented exactly.
  - Pointer pointees must match. `*void` accepts any pointer, `void*` converts to object pointers, and `str` and `*char` are interchangeable.
  - Literals and `null` follow the compiler's destination adaptation rules; for example, `200` does not fit in `i8`.
- **Argument counts:** Detects calls with too few or too many arguments, including `at least N` for variadic C prototypes.
- **Struct helper methods:** Checks that `construct` is private and takes no explicit arguments with a `void` return type. User-defined `free` methods must also take no explicit arguments and return `void`.
- **Member visibility:** Checks private struct and union fields and private struct methods. Private struct members are accessible only through `self` inside methods of their declaring struct; private union fields cannot be accessed.
- **Live syntax diagnostics:** Error recovery reports multiple problems in broken files while preserving editor features for intact code.

### Editor tools

- **Hover documentation:** Markdown documentation for functions, structs, unions, variables, primitive types, and keywords. Doc comments directly above declarations are shown in the popup; `///` comments are preferred.
- **Signature help:** Shows the active parameter while typing call arguments (`(` and `,` trigger it).
- **Document outline:** Lists functions, structs and their fields/methods, unions, and variables.
- **Syntax support:** TextMate highlighting plus bracket, comment, and auto-indent rules.

## Installation

The extension first looks for the packaged `crowc` executable on `PATH` and
starts it with `--lsp-serve`. If it is not available, it falls back to Python
when a CROWC source checkout is available. You can set `crow.lsp.command` to
the executable's full path when VS Code does not inherit the PATH containing
it. For the Python fallback, set `crow.lsp.compilerRoot` to the CROWC repository
root and, if needed, `crow.lsp.pythonPath` to the Python 3 executable.

### From the packaged extension

```bash
code --install-extension crow-lang-support-0.1.10.vsix
```

Or in VS Code, open the **Extensions** view, select **⋯**, then choose
**Install from VSIX...**.

### From source

```bash
npm install
npm run compile
npx vsce package --allow-missing-repository
```

Then install the generated `.vsix`, or press `F5` in VS Code to launch a
development host.

## Usage

Open any `.rv` file. The extension activates automatically.

| Trigger | Result |
|:--|:--|
| Hover over a name | Signature, type, and doc-comment popup |
| Type `.` or press `Ctrl+Space` | Context-aware completions, including fields and methods after member access |
| Type `:` after a name | Builtin types and your structs/unions |
| Type `(` or `,` in a call | Signature help with the active parameter |
| Type an identifier | Keywords, snippets, and in-scope symbols |

## Settings

| Setting | Default | Description |
|:--|:--|:--|
| `crow.lsp.compilerRoot` | Auto-detected | CROWC repository root containing `compiler/lsp.py` |
| `crow.lsp.pythonPath` | `python3` (`python` on Windows) | Python executable for the compiler LSP |
| `crow.lsp.command` | Auto-detected `crowc` | CROWC executable; launched with `--lsp-serve` |
| `crow.maxDiagnostics` | `200` | Maximum diagnostics per file |
| `crow.inlineSuggestions` | `true` | Parameter-name inlay hints |
| `crow.inlineTypeHints` | `true` | Literal-type inlay hints |
| `crow.argumentCountChecks` | `true` | Call argument-count diagnostics |
| `crow.datatypeMismatchChecks` | `true` | Assignment and argument type diagnostics |

## Notes on fidelity

The compiler LSP is the source of truth for syntax diagnostics. The local
TypeScript parser supplies the AST used by editor features and follows the
compiler grammar, including:

- Declarations: `fn`, `struct`, `union`, `include`, and `import`
- Types: generics (`struct Name<T>`), pointers (`*T`), arrays (`[N]T`), and results (`!T`)
- Control flow: `if/else`, `switch/case/default`, `for`, `while`, and `do-while`
- Struct literals (`Type { field = value }`), `new Type { ... }`, and C prototypes inside `include "h" { ... }` blocks

Block-level declarations accept `let` and `const`, matching the compiler.
`var` is accepted for top-level declarations and `for` initializers where
supported.

## Project layout

```text
src/
|-- lexer.ts       Tokenizer (port of the scanner in parser.py)
|-- parser.ts      Recovery parser supplying the editor AST
|-- ast.ts         AST node definitions
|-- types.ts       Type model and assignability checks
|-- analyzer.ts    Symbol table, scopes, type inference, and diagnostics
|-- hover.ts       Hover documentation
|-- completion.ts  Code completion
|-- inlay.ts       Parameter-name and type hints
|-- signature.ts   Signature help
|-- symbols.ts     Document outline
|-- diagnostics.ts Local semantic diagnostics
|-- store.ts       Per-document analysis cache
`-- extension.ts   LSP client, activation, and provider wiring
```
