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
import * as fs from 'node:fs';
import * as path from 'node:path';
import { LanguageClient, LanguageClientOptions, ServerOptions } from 'vscode-languageclient/node';
import { DocumentStore, readSettings, Settings } from './store';
import { completionsAt } from './completion';
import { hoverAt } from './hover';
import { signatureHelpAt } from './signature';
import { computeInlayHints } from './inlay';
import { documentSymbols } from './symbols';
import { createDiagnosticsEngine } from './diagnostics';

function findCompilerRoot(context: vscode.ExtensionContext): string {
  const configuredRoot = vscode.workspace
    .getConfiguration('crow')
    .get<string>('lsp.compilerRoot', '')
    .trim();
  const candidates = configuredRoot
    ? [configuredRoot]
    : [
        path.resolve(context.extensionPath, '..', '..'),
        ...(vscode.workspace.workspaceFolders ?? []).map((folder) => folder.uri.fsPath),
      ];

  for (const candidate of candidates) {
    const root = path.resolve(candidate);
    if (fs.existsSync(path.join(root, 'compiler', 'lsp.py'))) return root;
  }
  throw new Error(
    'Cannot find compiler/lsp.py. Set crow.lsp.compilerRoot to the CROWC repository root.',
  );
}

async function startLanguageClient(
  context: vscode.ExtensionContext,
  compilerRoot: string,
): Promise<void> {
  const config = vscode.workspace.getConfiguration('crow');
  const configuredPython = config.get<string>('lsp.pythonPath', '').trim();
  const command =
    configuredPython || (process.platform === 'win32' ? 'python' : 'python3');
  const serverOptions: ServerOptions = {
    command,
    args: ['-m', 'compiler.lsp'],
    options: { cwd: compilerRoot },
  };
  const clientOptions: LanguageClientOptions = {
    documentSelector: [{ scheme: 'file', language: 'crow' }],
  };
  const client = new LanguageClient(
    'crow',
    'CROWC Language Server',
    serverOptions,
    clientOptions,
  );
  context.subscriptions.push(client);
  await client.start();
}

export async function activate(context: vscode.ExtensionContext): Promise<void> {
  let compilerRoot: string | undefined;
  try {
    compilerRoot = findCompilerRoot(context);
    await startLanguageClient(context, compilerRoot);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    void vscode.window.showErrorMessage(`CROWC language server failed to start: ${message}`);
  }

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
          return completionsAt(
            state,
            document,
            position,
            document.uri.fsPath,
            compilerRoot,
          );
        },
      },
      '.',
    ),
    vscode.languages.registerHoverProvider({ language: 'crow' }, {
      provideHover(document, position) {
        const state = getState(document);
        if (!state) return undefined;
        return hoverAt(state, asPos(position), document.uri.fsPath, compilerRoot);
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
