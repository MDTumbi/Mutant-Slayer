/**
 * Deterministic AST-based & line-based mutator supporting TS, JS, HTML, CSS, and Python.
 */

import { readFileSync, readdirSync, existsSync } from 'fs';
import { resolve, extname } from 'path';
import { createHash } from 'crypto';
import * as ts from 'typescript';

export type MutantKind =
  | 'boundary_lt_lte'
  | 'boundary_gt_gte'
  | 'equality_strict_loose'
  | 'boolean_true_false'
  | 'arithmetic_plus_minus'
  | 'logical_and_or'
  | 'html_attr_toggle'
  | 'css_rule_flip'
  | 'python_op_flip';

export type MutantStatus = 'pending' | 'killed' | 'survived' | 'slayed' | 'skipped' | 'error';

export interface Mutant {
  id: string;
  file: string;
  kind: MutantKind;
  original: string;
  mutated: string;
  line: number;
  column: number;
  endLine: number;
  endColumn: number;
}

export interface MutationResult {
  mutants: Mutant[];
  filesScanned: number;
  errors: string[];
}

/**
 * Generates a stable ID for a mutant based on its location and transformation.
 */
function generateMutantId(file: string, kind: MutantKind, line: number, column: number, original: string): string {
  const hash = createHash('sha256')
    .update(`${file}:${kind}:${line}:${column}:${original}`)
    .digest('hex')
    .slice(0, 16);
  return `MUT-${kind.toUpperCase()}-${hash}`;
}

/**
 * Gets line and column from a position in source text.
 */
function getLineAndColumn(source: string, pos: number): { line: number; column: number } {
  let line = 1;
  let column = 1;
  for (let i = 0; i < pos; i++) {
    if (source[i] === '\n') {
      line++;
      column = 1;
    } else {
      column++;
    }
  }
  return { line, column };
}

/**
 * Helper to build a token mutant object.
 */
function buildTokenMutant(
  sourceFile: ts.SourceFile,
  source: string,
  file: string,
  node: ts.Node,
  kind: MutantKind,
  original: string,
  mutated: string
): Mutant {
  const { line, column } = getLineAndColumn(source, node.getStart(sourceFile));
  const { line: endLine, column: endColumn } = getLineAndColumn(source, node.getEnd());
  return {
    id: generateMutantId(file, kind, line, column, original),
    file,
    kind,
    original,
    mutated,
    line,
    column,
    endLine,
    endColumn,
  };
}

/**
 * Mutation visitors for TypeScript/JavaScript AST nodes.
 */
function createMutationVisitors(sourceFile: ts.SourceFile, source: string, file: string): Record<MutantKind, (node: ts.Node) => Mutant[]> {
  return {
    boundary_lt_lte: (node) => {
      const mutants: Mutant[] = [];
      if (node.kind === ts.SyntaxKind.LessThanToken || node.kind === ts.SyntaxKind.LessThanEqualsToken) {
        const original = node.getText(sourceFile);
        const mutated = original === '<' ? '<=' : '<';
        mutants.push(buildTokenMutant(sourceFile, source, file, node, 'boundary_lt_lte', original, mutated));
      }
      return mutants;
    },

    boundary_gt_gte: (node) => {
      const mutants: Mutant[] = [];
      if (node.kind === ts.SyntaxKind.GreaterThanToken || node.kind === ts.SyntaxKind.GreaterThanEqualsToken) {
        const original = node.getText(sourceFile);
        const mutated = original === '>' ? '>=' : '>';
        mutants.push(buildTokenMutant(sourceFile, source, file, node, 'boundary_gt_gte', original, mutated));
      }
      return mutants;
    },

    equality_strict_loose: (node) => {
      const mutants: Mutant[] = [];
      if (
        node.kind === ts.SyntaxKind.EqualsEqualsEqualsToken ||
        node.kind === ts.SyntaxKind.ExclamationEqualsEqualsToken ||
        node.kind === ts.SyntaxKind.EqualsEqualsToken ||
        node.kind === ts.SyntaxKind.ExclamationEqualsToken
      ) {
        const original = node.getText(sourceFile);
        let mutated: string;
        if (original === '===') mutated = '==';
        else if (original === '!==') mutated = '!=';
        else if (original === '==') mutated = '===';
        else if (original === '!=') mutated = '!==';
        else return mutants;
        mutants.push(buildTokenMutant(sourceFile, source, file, node, 'equality_strict_loose', original, mutated));
      }
      return mutants;
    },

    boolean_true_false: (node) => {
      const mutants: Mutant[] = [];
      if (node.kind === ts.SyntaxKind.TrueKeyword || node.kind === ts.SyntaxKind.FalseKeyword) {
        const original = node.getText(sourceFile);
        const mutated = original === 'true' ? 'false' : 'true';
        mutants.push(buildTokenMutant(sourceFile, source, file, node, 'boolean_true_false', original, mutated));
      }
      return mutants;
    },

    arithmetic_plus_minus: (node) => {
      const mutants: Mutant[] = [];
      if (node.kind === ts.SyntaxKind.PlusToken || node.kind === ts.SyntaxKind.MinusToken) {
        const original = node.getText(sourceFile);
        const mutated = original === '+' ? '-' : '+';
        mutants.push(buildTokenMutant(sourceFile, source, file, node, 'arithmetic_plus_minus', original, mutated));
      }
      return mutants;
    },

    logical_and_or: (node) => {
      const mutants: Mutant[] = [];
      if (node.kind === ts.SyntaxKind.AmpersandAmpersandToken || node.kind === ts.SyntaxKind.BarBarToken) {
        const original = node.getText(sourceFile);
        const mutated = original === '&&' ? '||' : '&&';
        mutants.push(buildTokenMutant(sourceFile, source, file, node, 'logical_and_or', original, mutated));
      }
      return mutants;
    },

    html_attr_toggle: () => [],
    css_rule_flip: () => [],
    python_op_flip: () => [],
  };
}

/**
 * Scans a TypeScript/JavaScript file using AST.
 */
function scanJsTsFile(filePath: string, kinds: MutantKind[]): Mutant[] {
  const source = readFileSync(filePath, 'utf-8');
  const sourceFile = ts.createSourceFile(
    filePath,
    source,
    ts.ScriptTarget.Latest,
    true,
    filePath.endsWith('.tsx') || filePath.endsWith('.jsx') ? ts.ScriptKind.TSX : ts.ScriptKind.JS
  );
  const visitors = createMutationVisitors(sourceFile, source, filePath);
  const mutants: Mutant[] = [];

  function visit(node: ts.Node): void {
    for (const kind of kinds) {
      if (visitors[kind]) {
        mutants.push(...visitors[kind](node));
      }
    }
    if (ts.isBinaryExpression(node)) {
      const opToken = node.operatorToken;
      for (const kind of kinds) {
        if (visitors[kind]) {
          mutants.push(...visitors[kind](opToken));
        }
      }
    }
    ts.forEachChild(node, visit);
  }

  visit(sourceFile);
  return mutants;
}

/**
 * Scans an HTML file for HTML attribute toggles.
 */
function scanHtmlFile(filePath: string): Mutant[] {
  const source = readFileSync(filePath, 'utf-8');
  const mutants: Mutant[] = [];
  const attrRegex = /(data-[a-zA-Z0-9_-]+|disabled|checked|selected|readonly|required)\s*=\s*(["'])(true|false)\2/gi;
  let match: RegExpExecArray | null;

  while ((match = attrRegex.exec(source)) !== null) {
    const attrName = match[1];
    const quote = match[2];
    const originalBool = match[3] ?? '';
    const mutatedBool = originalBool.toLowerCase() === 'true' ? 'false' : 'true';
    const original = `${attrName}=${quote}${originalBool}${quote}`;
    const mutated = `${attrName}=${quote}${mutatedBool}${quote}`;
    const pos = match.index;
    const { line, column } = getLineAndColumn(source, pos);
    const endPos = pos + original.length;
    const { line: endLine, column: endColumn } = getLineAndColumn(source, endPos);

    mutants.push({
      id: generateMutantId(filePath, 'html_attr_toggle', line, column, original),
      file: filePath,
      kind: 'html_attr_toggle',
      original,
      mutated,
      line,
      column,
      endLine,
      endColumn,
    });
  }

  return mutants;
}

/**
 * Scans a CSS file for CSS rule flips (e.g. margin/padding/left/right/top/bottom/display).
 */
function scanCssFile(filePath: string): Mutant[] {
  const source = readFileSync(filePath, 'utf-8');
  const mutants: Mutant[] = [];
  const cssRegex = /(margin|padding|left|right|top|bottom):[ \t]*([^;\n]{1,60});/gi;
  let match: RegExpExecArray | null;

  while ((match = cssRegex.exec(source)) !== null) {
    const prop = match[1] ?? '';
    const val = (match[2] ?? '').trim();
    if (val === '0' || val === 'auto') continue;

    const original = `${prop}: ${val};`;
    const mutated = `${prop}: 0;`;
    const pos = match.index;
    const { line, column } = getLineAndColumn(source, pos);
    const endPos = pos + original.length;
    const { line: endLine, column: endColumn } = getLineAndColumn(source, endPos);

    mutants.push({
      id: generateMutantId(filePath, 'css_rule_flip', line, column, original),
      file: filePath,
      kind: 'css_rule_flip',
      original,
      mutated,
      line,
      column,
      endLine,
      endColumn,
    });
  }

  return mutants;
}

/**
 * Scans a Python file for operator flips (== -> !=, < -> >=, etc.).
 */
function scanPythonFile(filePath: string): Mutant[] {
  const source = readFileSync(filePath, 'utf-8');
  const mutants: Mutant[] = [];
  const lines = source.split('\n');

  for (let i = 0; i < lines.length; i++) {
    const lineText = lines[i] ?? '';
    const lineNum = i + 1;

    const replacements: Array<[string, string]> = [
      [' == ', ' != '],
      [' != ', ' == '],
      [' <= ', ' > '],
      [' >= ', ' < '],
      [' < ', ' >= '],
      [' > ', ' <= '],
      [' and ', ' or '],
      [' or ', ' and '],
    ];

    for (const [origOp, mutOp] of replacements) {
      let idx = lineText.indexOf(origOp);
      while (idx !== -1) {
        const column = idx + 1;
        const original = origOp.trim();
        const mutated = mutOp.trim();
        const endColumn = column + original.length;

        mutants.push({
          id: generateMutantId(filePath, 'python_op_flip', lineNum, column, original),
          file: filePath,
          kind: 'python_op_flip',
          original,
          mutated,
          line: lineNum,
          column,
          endLine: lineNum,
          endColumn,
        });

        idx = lineText.indexOf(origOp, idx + 1);
      }
    }
  }

  return mutants;
}

/**
 * Recursively walks a directory to find source files.
 */
function scanDirectory(dir: string, files: string[] = []): string[] {
  const ignoredDirs = new Set(['node_modules', '.git', 'dist', 'reports', 'logs', '.omega', '.tirion', '.tirion-home', '.agents']);
  const entries = readdirSync(dir, { withFileTypes: true });

  for (const entry of entries) {
    const fullPath = resolve(dir, entry.name);
    if (entry.isDirectory()) {
      if (!entry.name.startsWith('.') && !ignoredDirs.has(entry.name)) {
        scanDirectory(fullPath, files);
      }
    } else {
      const ext = extname(entry.name).toLowerCase();
      const name = entry.name;
      const isTest = name.endsWith('.test.ts') || name.endsWith('.test.tsx') || name.endsWith('.test.js') ||
                     name.endsWith('.spec.ts') || name.endsWith('.spec.tsx') || name.endsWith('.spec.js') ||
                     name.startsWith('test_') || name.endsWith('_test.py');
      const isDts = name.endsWith('.d.ts');

      if (!isTest && !isDts) {
        if (['.ts', '.tsx', '.js', '.mjs', '.jsx', '.html', '.css', '.py'].includes(ext)) {
          files.push(fullPath);
        }
      }
    }
  }
  return files;
}

/**
 * Main entry point: scans a target directory for mutants across multiple languages.
 */
export function scanForMutants(
  targetDir: string,
  kinds: MutantKind[] = [
    'boundary_lt_lte',
    'boundary_gt_gte',
    'equality_strict_loose',
    'boolean_true_false',
    'arithmetic_plus_minus',
    'logical_and_or',
    'html_attr_toggle',
    'css_rule_flip',
    'python_op_flip',
  ]
): MutationResult {
  const resolvedDir = resolve(targetDir);
  if (!existsSync(resolvedDir)) {
    return { mutants: [], filesScanned: 0, errors: [`Target directory does not exist: ${resolvedDir}`] };
  }

  const files = scanDirectory(resolvedDir).sort((a, b) => a.localeCompare(b));
  const allMutants: Mutant[] = [];
  const errors: string[] = [];

  for (const file of files) {
    try {
      const ext = extname(file).toLowerCase();
      if (['.ts', '.tsx', '.js', '.mjs', '.jsx'].includes(ext)) {
        allMutants.push(...scanJsTsFile(file, kinds));
      } else if (ext === '.html' && kinds.includes('html_attr_toggle')) {
        allMutants.push(...scanHtmlFile(file));
      } else if (ext === '.css' && kinds.includes('css_rule_flip')) {
        allMutants.push(...scanCssFile(file));
      } else if (ext === '.py' && kinds.includes('python_op_flip')) {
        allMutants.push(...scanPythonFile(file));
      }
    } catch (err) {
      errors.push(`Failed to scan ${file}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  return {
    mutants: allMutants,
    filesScanned: files.length,
    errors,
  };
}

/**
 * Applies a mutant mutation to source code.
 */
export function applyMutant(source: string, mutant: Mutant): string {
  const lines = source.split('\n');
  const lineIdx = mutant.line - 1;
  if (lineIdx < 0 || lineIdx >= lines.length) return source;

  const line = lines[lineIdx] ?? '';
  const colIdx = mutant.column - 1;

  const before = line.slice(0, colIdx);
  const after = line.slice(colIdx + mutant.original.length);
  lines[lineIdx] = before + mutant.mutated + after;

  return lines.join('\n');
}
