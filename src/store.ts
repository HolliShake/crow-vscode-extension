// Per-document analysis cache, keyed by document URI and version.

import * as vscode from 'vscode';
import { analyze, Analysis, AnalysisSettings } from './analyzer';
import { parseCrow } from './parser';

export interface Settings extends AnalysisSettings {
  maxDiagnostics: number;
}

export function readSettings(): Settings {
  const config = vscode.workspace.getConfiguration('crow');
  return {
    inlineSuggestions: config.get<boolean>('inlineSuggestions', true),
    inlineTypeHints: config.get<boolean>('inlineTypeHints', true),
    argumentCountChecks: config.get<boolean>('argumentCountChecks', true),
    datatypeMismatchChecks: config.get<boolean>('datatypeMismatchChecks', true),
    maxDiagnostics: config.get<number>('maxDiagnostics', 200),
  };
}

export interface DocState {
  version: number;
  analysis: Analysis;
}

export class DocumentStore {
  private cache = new Map<string, DocState>();

  get(document: vscode.TextDocument, settings: Settings): DocState {
    const key = document.uri.toString();
    const cached = this.cache.get(key);
    if (cached && cached.version === document.version) {
      return cached;
    }

    const parsed = parseCrow(document.getText(), settings.maxDiagnostics);
    const analysis = analyze(
      parsed.program,
      parsed.diagnostics,
      parsed.comments,
      parsed.tokens,
      settings,
      settings.maxDiagnostics,
    );
    const state: DocState = { version: document.version, analysis };
    this.cache.set(key, state);
    if (this.cache.size > 64) {
      const first = this.cache.keys().next();
      if (!first.done) this.cache.delete(first.value);
    }
    return state;
  }

  invalidate(uri: vscode.Uri): void {
    this.cache.delete(uri.toString());
  }
}
