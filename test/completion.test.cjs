const assert = require('node:assert/strict');
const Module = require('node:module');
const test = require('node:test');
const { analyze } = require('../out/analyzer');
const { parseCrow } = require('../out/parser');

const completionItemKinds = {
  Enum: 'enum',
  Field: 'field',
  Function: 'function',
  Keyword: 'keyword',
  Method: 'method',
  Snippet: 'snippet',
  Struct: 'struct',
  TypeParameter: 'typeParameter',
  Variable: 'variable',
};

class CompletionItem {
  constructor(label, kind) {
    this.label = label;
    this.kind = kind;
  }
}

const vscodeMock = {
  CompletionItem,
  CompletionItemKind: completionItemKinds,
  MarkdownString: class MarkdownString {
    constructor(value) {
      this.value = value;
    }
  },
  SnippetString: class SnippetString {
    constructor(value) {
      this.value = value;
    }
  },
};

const originalLoad = Module._load;
Module._load = function (request, parent, isMain) {
  if (request === 'vscode') return vscodeMock;
  return originalLoad.call(this, request, parent, isMain);
};
const { completionsAt } = require('../out/completion');
Module._load = originalLoad;

function completions(source) {
  const cursorOffset = source.indexOf('|');
  assert.notEqual(cursorOffset, -1, 'source should contain a cursor marker');
  const text = source.slice(0, cursorOffset) + source.slice(cursorOffset + 1);
  const beforeCursor = text.slice(0, cursorOffset);
  const lines = beforeCursor.split('\n');
  const position = { line: lines.length - 1, character: lines[lines.length - 1].length };
  const parsed = parseCrow(text, 200);
  const analysis = analyze(
    parsed.program,
    parsed.diagnostics,
    parsed.comments,
    parsed.tokens,
    {},
    200,
  );
  return completionsAt({ analysis }, {}, position);
}

function fieldCompletions(source) {
  return completions(source)
    .filter((item) => item.kind === completionItemKinds.Field);
}

test('intrinsic functions are completed with their signatures', () => {
  const items = completions(`fn main(): i32 {
    pan|
    return 0;
}
`);
  const panic = items.find((item) => item.label === 'panic');
  assert.equal(panic.kind, completionItemKinds.Function);
  assert.equal(panic.detail, 'fn panic(error: Error): void');
});

test('struct literal field completions include public and private fields with visibility', () => {
  const fields = fieldCompletions(`struct Item {
    pub visible: i32;
    hidden: i32;
}
fn main(): i32 {
    let item: Item = Item {
        |
    };
    return 0;
}
`);

  assert.deepEqual(fields.map((field) => field.label).sort(), ['hidden', 'visible']);
  assert.match(fields.find((field) => field.label === 'visible').detail, /^public field:/);
  assert.match(fields.find((field) => field.label === 'hidden').detail, /^private field:/);
});

test('Error is available as a built-in struct with field completions', () => {
  const fields = fieldCompletions(`fn main(): i32 {
    let failure: Error = Error {
        |
    };
    return 0;
}
`);

  assert.deepEqual(fields.map((field) => field.label).sort(), [
    'column',
    'file',
    'line',
    'message',
  ]);
  assert(fields.every((field) => field.detail.startsWith('public field: Error.')));

  const typeItems = completions(`fn main(): i32 {
    let failure: |Error = Error {};
    return 0;
}
`);
  const errorType = typeItems.find((item) => item.label === 'Error');
  assert.equal(errorType.kind, completionItemKinds.Struct);
  assert.equal(errorType.detail, 'struct Error');
});

test('struct literal completions omit initialized fields after commas', () => {
  const fields = fieldCompletions(`struct Item {
    pub first: i32;
    pub second: i32;
}
fn main(): i32 {
    let item: Item = Item {
        first = 1,
        |
    };
    return 0;
}
`);

  assert.deepEqual(fields.map((field) => field.label), ['second']);
});

test('new struct literal completions filter by a partially typed field name', () => {
  const fields = fieldCompletions(`struct Item {
    pub public_value: i32;
    private_value: i32;
}
fn main(): i32 {
    let item: *Item = new Item { priv| };
    return 0;
}
`);

  assert.deepEqual(fields.map((field) => field.label), ['private_value']);
});

test('commas inside a field value do not start a new field completion context', () => {
  const fields = fieldCompletions(`struct Item {
    pub value: i32;
    pub other: i32;
}
fn pair(left: i32, right: i32): i32 { return left + right; }
fn main(): i32 {
    let item: Item = Item {
        value = pair(1, |)
    };
    return 0;
}
`);

  assert.deepEqual(fields, []);
});
