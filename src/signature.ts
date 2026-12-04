// Signature help: shows the function signature (with the active parameter
// highlighted) while typing arguments inside a call.

import * as vscode from 'vscode';
import { Analysis, containsPos, fnModelAt, resolveSymbol } from './analyzer';
import { CrowPos } from './ast';
import { BUILTIN_FUNCTIONS } from './builtins';
import { buildFnSignature } from './hover';
import { Token } from './lexer';
import { DocState } from './store';
import { typeToString } from './types';

export function signatureHelpAt(
  state: DocState,
  position: vscode.Position,
): vscode.SignatureHelp | undefined {
  const analysis = state.analysis;
  const tokens = analysis.tokens;
  const line = position.line;
  const column = position.character;

  // Walk backwards from the cursor to find the enclosing `(`, counting depth.
  let depth = 0;
  let openIdx = -1;
  for (let i = tokens.length - 1; i >= 0; i--) {
    const t = tokens[i];
    if (t.start.line > line || (t.start.line === line && t.start.column > column)) continue;
    if (t.type !== 'sym') continue;
    if (t.value === ')' || t.value === '}' || t.value === ';') {
      depth += t.value === ')' ? 1 : 100; // `}`/`;` definitely end the call context
    } else if (t.value === '(' || t.value === '{') {
      depth -= t.value === '(' ? 1 : 100;
      if (depth < 0) {
        openIdx = i;
        break;
      }
    }
  }
  if (openIdx < 0) return undefined;

  // The token(s) before `(` should be an identifier (optionally `a.b`).
  let calleeSegments: string[] = [];
  let j = openIdx - 1;
  if (j >= 0 && tokens[j].type === 'idn') {
    calleeSegments.push(tokens[j].value);
    j -= 1;
    while (j >= 1 && tokens[j].type === 'sym' && tokens[j].value === '.' && tokens[j - 1].type === 'idn') {
      calleeSegments.unshift(tokens[j - 1].value);
      j -= 2;
    }
  }
  if (calleeSegments.length === 0) return undefined;

  const fn = resolveFunction(analysis, calleeSegments, {
    line,
    column,
  });
  const calleeName = calleeSegments[0];
  const cursorPos = { line, column };
  const symbol = calleeSegments.length === 1
    ? resolveSymbol(analysis, calleeName, fnModelAt(analysis, cursorPos), cursorPos)
    : undefined;
  const builtin =
    calleeSegments.length === 1 && !symbol
      ? BUILTIN_FUNCTIONS[calleeName as keyof typeof BUILTIN_FUNCTIONS]
      : undefined;
  if (!fn && !builtin) return undefined;

  // Count top-level commas between `(` and the cursor for the active parameter.
  let active = 0;
  let localDepth = 0;
  for (let i = openIdx + 1; i < tokens.length; i++) {
    const t = tokens[i];
    if (t.type === 'eof') break;
    if (
      t.start.line > line ||
      (t.start.line === line && t.start.column >= column)
    ) {
      break;
    }
    if (t.type === 'sym') {
      if (t.value === '(' || t.value === '[' || t.value === '{') localDepth += 1;
      else if (t.value === ')' || t.value === ']' || t.value === '}') localDepth -= 1;
      else if (t.value === ',' && localDepth === 0) active += 1;
    }
  }

  const parameters = fn?.params ?? builtin?.params.map((param) => ({
    name: param.name,
    type: { category: param.type === 'Error' ? 'named' as const : 'str' as const, name: param.type },
  })) ?? [];
  const signature = new vscode.SignatureInformation(
    fn
      ? buildFnSignature(fn)
      : `fn ${calleeSegments[0]}(${parameters.map((param) => `${param.name}: ${typeToString(param.type)}`).join(', ')}): ${builtin?.returnType}`,
  );
  signature.parameters = parameters.map((p) =>
    new vscode.ParameterInformation(`${p.name}: ${typeToString(p.type)}`),
  );
  if (fn?.variadic) {
    signature.parameters.push(new vscode.ParameterInformation('...'));
  }

  const help = new vscode.SignatureHelp();
  help.signatures = [signature];
  help.activeSignature = 0;
  help.activeParameter = Math.min(active, signature.parameters.length - 1);
  return help;
}

function resolveFunction(
  analysis: Analysis,
  segments: string[],
  pos: CrowPos,
) {
  if (segments.length === 1) {
    return analysis.functions.get(segments[0]);
  }
  const root = segments[0];
  const methodName = segments[segments.length - 1];
  const structInfo = analysis.structs.get(root);
  if (structInfo) {
    return structInfo.methods.find((m) => m.name === methodName);
  }
  // var of struct type — check visible scopes via a fresh model lookup
  const global = analysis.globals.get(root);
  if (global && (global.type.category === 'named' || global.type.category === 'generic')) {
    const struct = analysis.structs.get(global.type.name ?? '');
    if (struct) return struct.methods.find((m) => m.name === methodName);
  }
  for (const model of analysis.fnModels.values()) {
    if (!containsPos(model.fn.start, model.fn.end, pos)) continue;
    const param = model.params.get(root);
    if (param && (param.type.category === 'named' || param.type.category === 'generic')) {
      const struct = analysis.structs.get(param.type.name ?? '');
      if (struct) return struct.methods.find((m) => m.name === methodName);
    }
  }
  return undefined;
}

export function createSignatureHelpProvider(getState: (doc: vscode.TextDocument) => DocState) {
  return {
    provideSignatureHelp(
      document: vscode.TextDocument,
      position: vscode.Position,
    ): vscode.SignatureHelp | undefined {
      const state = getState(document);
      return signatureHelpAt(state, position);
    },
  };
}
