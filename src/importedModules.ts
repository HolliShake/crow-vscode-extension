import * as fs from 'node:fs';
import * as path from 'node:path';
import { Analysis, analyze } from './analyzer';
import { ImportDecl } from './ast';
import { parseCrow } from './parser';

const importedModuleCache = new Map<string, { modifiedAt: number; analysis: Analysis }>();

export function importedModuleAnalysis(
  analysis: Analysis,
  alias: string,
  documentPath?: string,
  compilerRoot?: string,
): Analysis | undefined {
  if (!documentPath) return undefined;

  const importDecl = analysis.program.decls.find(
    (decl): decl is ImportDecl =>
      'decl' in decl &&
      decl.decl === 'import' &&
      (decl.alias?.value ?? defaultModuleAlias(decodeString(decl.module.value))) === alias,
  );
  if (!importDecl) return undefined;

  const modulePath = resolveModulePath(
    decodeString(importDecl.module.value),
    documentPath,
    compilerRoot,
  );
  if (!modulePath) return undefined;

  const modifiedAt = fs.statSync(modulePath).mtimeMs;
  const cached = importedModuleCache.get(modulePath);
  if (cached?.modifiedAt === modifiedAt) return cached.analysis;

  const parsed = parseCrow(fs.readFileSync(modulePath, 'utf8'));
  const moduleAnalysis = analyze(
    parsed.program,
    parsed.diagnostics,
    parsed.comments,
    parsed.tokens,
    analysis.settings,
    200,
  );
  importedModuleCache.set(modulePath, { modifiedAt, analysis: moduleAnalysis });
  return moduleAnalysis;
}

function decodeString(value: string): string {
  return value.replace(/\\(u.{4}|U.{8}|.)/g, (_match, escaped: string) => {
    if (escaped[0] === 'u' || escaped[0] === 'U') {
      return String.fromCodePoint(parseInt(escaped.slice(1), 16));
    }
    return ({
      n: '\n',
      t: '\t',
      r: '\r',
      v: '\v',
      f: '\f',
      '0': '\0',
      '\\': '\\',
      "'": "'",
      '"': '"',
    } as Record<string, string>)[escaped] ?? escaped;
  });
}

function defaultModuleAlias(spec: string): string {
  return spec.split(/[/:]/).pop() ?? spec;
}

function resolveModulePath(
  spec: string,
  documentPath: string,
  compilerRoot?: string,
): string | undefined {
  if (!spec.includes(':')) {
    const resolved = path.resolve(path.dirname(documentPath), spec);
    const modulePath = path.extname(resolved).toLowerCase() === '.rv'
      ? resolved
      : `${resolved}.rv`;
    return fs.existsSync(modulePath) ? modulePath : undefined;
  }

  const [prefix, remainder] = spec.split(':', 2);
  const prefixParts = prefix.replace(/\./g, '/').split('/').filter(Boolean);
  const remainderParts = remainder.split('/').filter(Boolean);
  const roots = compilerRoot ? [path.resolve(compilerRoot)] : [];
  let directory = path.dirname(documentPath);
  while (true) {
    roots.push(directory);
    const parent = path.dirname(directory);
    if (parent === directory) break;
    directory = parent;
  }

  for (const root of roots) {
    const resolved = path.join(root, ...prefixParts, ...remainderParts);
    const modulePath = path.extname(resolved).toLowerCase() === '.rv'
      ? resolved
      : `${resolved}.rv`;
    if (fs.existsSync(modulePath)) return modulePath;
  }
  return undefined;
}
