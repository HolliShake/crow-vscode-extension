const assert = require('node:assert/strict');
const test = require('node:test');
const { analyze } = require('../out/analyzer');
const { KEYWORD, tokenize } = require('../out/lexer');
const { parseCrow } = require('../out/parser');

function semanticDiagnostics(source) {
  const parsed = parseCrow(source, 200);
  return analyze(
    parsed.program,
    parsed.diagnostics,
    parsed.comments,
    parsed.tokens,
    {},
    200,
  ).diagnostics.filter((diagnostic) => diagnostic.source === 'crow-check');
}

test('all declared keywords are tokenized as keywords', () => {
  for (const keyword of Object.values(KEYWORD)) {
    assert.equal(tokenize(keyword).tokens[0].type, 'key', keyword);
  }
});

test('error and panic intrinsics accept their declared types', () => {
  const diagnostics = semanticDiagnostics(`fn calculate(): !i32 {
    return error("calculation failed");
}
fn main(): i32 {
    let failure: Error = error("calculation failed");
    panic(failure);
    panic(error("calculation failed"));
    let result: !i32 = calculate();
    return 0;
}
`);
  assert.deepEqual(diagnostics, []);
});

test('Error is globally available with its built-in fields', () => {
  const diagnostics = semanticDiagnostics(`fn main(): i32 {
    let failure: Error = Error { line = "not an integer" };
    return 0;
}
`);
  assert.equal(diagnostics.length, 1);
  assert.match(diagnostics[0].message, /field 'line' of 'Error'/);
});

test('error and panic intrinsics report invalid arguments', () => {
  const diagnostics = semanticDiagnostics(`fn main(): i32 {
    let failure: Error = error(1);
    panic();
    panic("not an Error");
    return 0;
}
`);
  assert.equal(diagnostics.length, 3);
  assert(diagnostics.some((diagnostic) => diagnostic.message.includes("argument 1 of 'error'")));
  assert(diagnostics.some((diagnostic) => diagnostic.message.includes("expects 1 argument")));
  assert(diagnostics.some((diagnostic) => diagnostic.message.includes("argument 1 of 'panic'")));
});

test('user-defined error and panic functions override intrinsics', () => {
  const diagnostics = semanticDiagnostics(`fn error(message: i32): i32 { return message; }
fn panic(error: i32): i32 { return error; }
fn main(): i32 {
    let result: i32 = error(1);
    panic(2);
    return 0;
}
`);
  assert.deepEqual(diagnostics, []);
});

test('private struct members are available through self in their own methods', () => {
  const diagnostics = semanticDiagnostics(`struct Item {
    hidden: i32;
    fn secret(): i32 { return self.hidden; }
    pub fn reveal(): i32 { return self.secret(); }
}
fn main(): i32 {
    let item: Item = Item {};
    return item.reveal();
}
`);
  assert.deepEqual(diagnostics, []);
});

test('private members reject free-function and other-instance access', () => {
  const diagnostics = semanticDiagnostics(`struct Item {
    hidden: i32;
    fn secret(): i32 { return self.hidden; }
    fn read_other(other: *Item): i32 { return other.hidden; }
}
fn main(): i32 {
    let item: Item = Item { hidden = 1 };
    item.secret();
    return item.hidden;
}
`);
  assert.equal(diagnostics.length, 3);
  assert(diagnostics.every((diagnostic) => diagnostic.message.startsWith('private ')));
});

test('struct literals allow initializing public and private fields by value and allocation', () => {
  const diagnostics = semanticDiagnostics(`struct Item {
    hidden: i32;
    pub visible: i32;
}
fn main(): i32 {
    let value: Item = Item { hidden = 1, visible = 2 };
    let allocated: *Item = new Item { hidden = 3, visible = 4 };
    return 0;
}
`);
  assert.deepEqual(diagnostics, []);
});

test('private union fields are inaccessible', () => {
  const diagnostics = semanticDiagnostics(`union Value {
    hidden: i32;
}
fn main(): i32 {
    let value: Value = Value { hidden = 2 };
    return value.hidden;
}
`);
  assert.equal(diagnostics.length, 1);
  assert(diagnostics.every((diagnostic) => diagnostic.message.startsWith('private ')));
});
