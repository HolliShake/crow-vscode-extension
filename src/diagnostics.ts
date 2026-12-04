// Live diagnostics engine: parses every open .rv file and reports
// syntax errors plus semantic findings (datatype mismatches, argument count
// mismatches) with the crowc error-message style, debounced while typing.

import * as vscode from 'vscode';
import { containsPos } from './analyzer';
import { CrowDiagnostic } from './ast';
import { DocumentStore, Settings } from './store';

export function createDiagnosticsEngine(
  store: DocumentStore,
  readSettings: () => Settings,
): {
  analyze: (document: vscode.TextDocument) => void;
  reanalyzeAll: () => void;
  dispose: () => void;
} {
  const collection = vscode.languages.createDiagnosticCollection('crow');
  const timers = new Map<string, NodeJS.Timeout>();
  const DEBOUNCE_MS = 250;

  function severityToVscode(d: CrowDiagnostic): vscode.DiagnosticSeverity {
    if (d.severity === 'warning') return vscode.DiagnosticSeverity.Warning;
    if (d.severity === 'info') return vscode.DiagnosticSeverity.Information;
    return vscode.DiagnosticSeverity.Error;
  }

  function analyzeNow(document: vscode.TextDocument): void {
    const settings = readSettings();
    const state = store.get(document, settings);
    const diagnostics: vscode.Diagnostic[] = [];

    for (const d of state.analysis.diagnostics) {
      const range = new vscode.Range(
        d.line,
        d.column,
        Math.max(d.endLine, d.line),
        d.endColumn > d.column ? d.endColumn : d.column + 1,
      );
      const diag = new vscode.Diagnostic(range, d.message, severityToVscode(d));
      diag.source = d.source;
      diagnostics.push(diag);
    }

    collection.set(document.uri, diagnostics);
  }

  function analyze(document: vscode.TextDocument): void {
    if (document.languageId !== 'crow') return;
    const key = document.uri.toString();
    const existing = timers.get(key);
    if (existing) clearTimeout(existing);
    const timer = setTimeout(() => {
      timers.delete(key);
      if (!vscode.workspace.textDocuments.includes(document)) {
        // document closed while waiting; still analyze the current text
      }
      try {
        analyzeNow(document);
      } catch {
        // keep editor responsive even on internal errors
      }
    }, DEBOUNCE_MS);
    timers.set(key, timer);
  }

  function reanalyzeAll(): void {
    for (const document of vscode.workspace.textDocuments) {
      if (document.languageId === 'crow') {
        store.invalidate(document.uri);
        analyzeNow(document);
      }
    }
  }

  const subscriptions: vscode.Disposable[] = [
    collection,
    vscode.workspace.onDidOpenTextDocument(analyze),
    vscode.workspace.onDidChangeTextDocument((event) => {
      if (event.contentChanges.length > 0 || event.reason === vscode.TextDocumentChangeReason.Undo || event.reason === vscode.TextDocumentChangeReason.Redo) {
        analyze(event.document);
      }
    }),
    vscode.workspace.onDidSaveTextDocument(analyze),
    vscode.workspace.onDidCloseTextDocument((document) => {
      const key = document.uri.toString();
      const timer = timers.get(key);
      if (timer) clearTimeout(timer);
      timers.delete(key);
      collection.delete(document.uri);
    }),
  ];

  return {
    analyze,
    reanalyzeAll,
    dispose(): void {
      for (const timer of timers.values()) clearTimeout(timer);
      timers.clear();
      for (const sub of subscriptions) sub.dispose();
    },
  };
}

// kept for potential future position-based queries
void containsPos;
