// Crow Language Support for Visual Studio Code.
//
// Implements, driven by a pure-TypeScript port of the crowc parser:
//  [1] inline suggestions   (inlay parameter-name hints at call sites)
//  [2] auto completion      (keywords, snippets, scope symbols, fields, types)
//  [3] type hints           (inlay literal-type hints + hover type display)
//  [4] datatype mismatch    (semantic diagnostics on assignments & arguments)
//  [5] argument count       (semantic diagnostics on call arity, incl. variadic)
//  [6] more: hover docs, signature help, document outline, live diagnostics

import * as vscode from 'vscode';
import { DocumentStore, readSettings, Settings } from './store';
import { completionsAt } from './completion';
import { hoverAt } from './hover';
import { signatureHelpAt } from './signature';
import { computeInlayHints } from './inlay';
import { documentSymbols } from './symbols';
import { createDiagnosticsEngine } from './diagnostics';

export function activate(context: vscode.ExtensionContext): void {
  const store = new DocumentStore();
  const settings = (): Settings => readSettings();

  const getState = (document: vscode.TextDocument) => {
    if (document.languageId !== 'crow') return undefined;
    try {
      return store.get(document, settings());
    } catch {
      return undefined;
    }
  };

  const asPos = (position: vscode.Position) => ({ line: position.line, column: position.character });

  // Providers ---------------------------------------------------------------

  context.subscriptions.push(
    vscode.languages.registerCompletionItemProvider(
      { language: 'crow' },
      {
        provideCompletionItems(document, position) {
          const state = getState(document);
          if (!state) return [];
          return completionsAt(state, document, position);
        },
      },
      '.',
    ),
    vscode.languages.registerHoverProvider({ language: 'crow' }, {
      provideHover(document, position) {
        const state = getState(document);
        if (!state) return undefined;
        return hoverAt(state, asPos(position));
      },
    }),
    vscode.languages.registerSignatureHelpProvider(
      { language: 'crow' },
      {
        provideSignatureHelp(document, position) {
          const state = getState(document);
          if (!state) return undefined;
          return signatureHelpAt(state, position);
        },
      },
      '(', ',',
    ),
    vscode.languages.registerInlayHintsProvider({ language: 'crow' }, {
      provideInlayHints(document, range) {
        const state = getState(document);
        if (!state) return [];
        return computeInlayHints(state, range);
      },
    }),
    vscode.languages.registerDocumentSymbolProvider(
      { language: 'crow' },
      {
        provideDocumentSymbols(document) {
          const state = getState(document);
          if (!state) return [];
          return documentSymbols(state);
        },
      },
    ),
  );

  // Diagnostics -------------------------------------------------------------

  context.subscriptions.push(
    createDiagnosticsEngine(store, settings),
    vscode.workspace.onDidChangeConfiguration((event) => {
      if (event.affectsConfiguration('crow')) {
        // settings are re-read per analysis; just invalidate the caches
        for (const doc of vscode.workspace.textDocuments) {
          if (doc.languageId === 'crow') store.invalidate(doc.uri);
        }
      }
    }),
  );

  // Analyze all open .rv files on activation.
  for (const document of vscode.workspace.textDocuments) {
    if (document.languageId === 'crow') {
      store.get(document, settings());
    }
  }
}

export function deactivate(): void {
  // nothing to clean up
}
