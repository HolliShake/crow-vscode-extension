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

test('private members reject free-function, other-instance, and literal access', () => {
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
  assert.equal(diagnostics.length, 4);
  assert(diagnostics.every((diagnostic) => diagnostic.message.startsWith('private ')));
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
  assert.equal(diagnostics.length, 2);
  assert(diagnostics.every((diagnostic) => diagnostic.message.startsWith('private ')));
});
