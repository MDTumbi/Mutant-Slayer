/**
 * Deterministic AST-based & line-based mutator supporting TS, JS, HTML, CSS, and Python.
 */

import { readFileSync, readdirSync } from 'fs';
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
 * Mutation visitors for TypeScript/JavaScript AST nodes.
 */
function createMutationVisitors(sourceFile: ts.SourceFile, source: string, file: string): Record<MutantKind, (node: ts.Node) => Mutant[]> {
  return {
    boundary_lt_lte: (node) => {
      const mutants: Mutant[] = [];
      if (node.kind === ts.SyntaxKind.LessThanToken || node.kind === ts.SyntaxKind.LessThanEqualsToken) {
        const original = node.getText(sourceFile);
        const mutated = original === '<' ? '<=' : '<';
        const { line, column } = getLineAndColumn(source, node.getStart(sourceFile));
        const { line: endLine, column: endColumn } = getLineAndColumn(source, node.getEnd());
        mutants.push({
          id: generateMutantId(file, 'boundary_lt_lte', line, column, original),
          file,
          kind: 'boundary_lt_lte',
          original,
          mutated,
          line,
          column,
          endLine,
          endColumn,
        });
      }
      return mutants;
    },

    boundary_gt_gte: (node) => {
      const mutants: Mutant[] = [];
      if (node.kind === ts.SyntaxKind.GreaterThanToken || node.kind === ts.SyntaxKind.GreaterThanEqualsToken) {
        const original = node.getText(sourceFile);
        const mutated = original === '>' ? '>=' : '>';
        const { line, column } = getLineAndColumn(source, node.getStart(sourceFile));
        const { line: endLine, column: endColumn } = getLineAndColumn(source, node.getEnd());
        mutants.push({
          id: generateMutantId(file, 'boundary_gt_gte', line, column, original),
          file,
          kind: 'boundary_gt_gte',
          original,
          mutated,
          line,
          column,
          endLine,
          endColumn,
        });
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
        const { line, column } = getLineAndColumn(source, node.getStart(sourceFile));
        const { line: endLine, column: endColumn } = getLineAndColumn(source, node.getEnd());
        mutants.push({
          id: generateMutantId(file, 'equality_strict_loose', line, column, original),
          file,
          kind: 'equality_strict_loose',
          original,
          mutated,
          line,
          column,
          endLine,
          endColumn,
        });
      }
      return mutants;
    },

    boolean_true_false: (node) => {
      const mutants: Mutant[] = [];
      if (node.kind === ts.SyntaxKind.TrueKeyword || node.kind === ts.SyntaxKind.FalseKeyword) {
        const original = node.getText(sourceFile);
        const mutated = original === 'true' ? 'false' : 'true';
        const { line, column } = getLineAndColumn(source, node.getStart(sourceFile));
        const { line: endLine, column: endColumn } = getLineAndColumn(source, node.getEnd());
        mutants.push({
          id: generateMutantId(file, 'boolean_true_false', line, column, original),
          file,
          kind: 'boolean_true_false',
          original,
          mutated,
          line,
          column,
          endLine,
          endColumn,
        });
      }
      return mutants;
    },

    arithmetic_plus_minus: (node) => {
      const mutants: Mutant[] = [];
      if (node.kind === ts.SyntaxKind.PlusToken || node.kind === ts.SyntaxKind.MinusToken) {
        const original = node.getText(sourceFile);
        const mutated = original === '+' ? '-' : '+';
        const { line, column } = getLineAndColumn(source, node.getStart(sourceFile));
        const { line: endLine, column: endColumn } = getLineAndColumn(source, node.getEnd());
        mutants.push({
          id: generateMutantId(file, 'arithmetic_plus_minus', line, column, original),
          file,
          kind: 'arithmetic_plus_minus',
          original,
          mutated,
          line,
          column,
          endLine,
          endColumn,
        });
      }
      return mutants;
    },

    logical_and_or: (node) => {
      const mutants: Mutant[] = [];
      if (node.kind === ts.SyntaxKind.AmpersandAmpersandToken || node.kind === ts.SyntaxKind.BarBarToken) {
        const original = node.getText(sourceFile);
        const mutated = original === '&&' ? '||' : '&&';
        const { line, column } = getLineAndColumn(source, node.getStart(sourceFile));
        const { line: endLine, column: endColumn } = getLineAndColumn(source, node.getEnd());
        mutants.push({
          id: generateMutantId(file, 'logical_and_or', line, column, original),
          file,
          kind: 'logical_and_or',
          original,
          mutated,
          line,
          column,
          endLine,
          endColumn,
        });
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
function scanHtmlFile(filePath: string, kinds: MutantKind[]): Mutant[] {
  if (!kinds.includes('html_attr_toggle')) return [];
  const source = readFileSync(filePath, 'utf-8');
  const lines = source.split('\n');
  const mutants: Mutant[] = [];

  const toggles = [
    { original: 'required', mutated: '' },
    { original: 'disabled', mutated: '' },
    { original: 'hidden', mutated: '' },
    { original: 'type="submit"', mutated: 'type="button"' },
    { original: 'type="button"', mutated: 'type="submit"' },
  ];

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!line) continue;
    if (line.trim().startsWith('<!--')) continue;

    for (const t of toggles) {
      let idx = line.indexOf(t.original);
      while (idx !== -1) {
        // Ensure it's not part of a larger word if toggling attributes like required
        const lineNum = i + 1;
        const colNum = idx + 1;
        mutants.push({
          id: generateMutantId(filePath, 'html_attr_toggle', lineNum, colNum, t.original),
          file: filePath,
          kind: 'html_attr_toggle',
          original: t.original,
          mutated: t.mutated,
          line: lineNum,
          column: colNum,
          endLine: lineNum,
          endColumn: colNum + t.original.length,
        });
        idx = line.indexOf(t.original, idx + t.original.length);
      }
    }
  }
  return mutants;
}

/**
 * Scans a CSS file for rule flips.
 */
function scanCssFile(filePath: string, kinds: MutantKind[]): Mutant[] {
  if (!kinds.includes('css_rule_flip')) return [];
  const source = readFileSync(filePath, 'utf-8');
  const lines = source.split('\n');
  const mutants: Mutant[] = [];

  const flips = [
    { original: 'display: none', mutated: 'display: block' },
    { original: 'display: block', mutated: 'display: none' },
    { original: 'visibility: hidden', mutated: 'visibility: visible' },
    { original: 'visibility: visible', mutated: 'visibility: hidden' },
    { original: 'pointer-events: none', mutated: 'pointer-events: auto' },
    { original: 'pointer-events: auto', mutated: 'pointer-events: none' },
  ];

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!line) continue;
    if (line.trim().startsWith('/*')) continue;

    for (const f of flips) {
      let idx = line.indexOf(f.original);
      while (idx !== -1) {
        const lineNum = i + 1;
        const colNum = idx + 1;
        mutants.push({
          id: generateMutantId(filePath, 'css_rule_flip', lineNum, colNum, f.original),
          file: filePath,
          kind: 'css_rule_flip',
          original: f.original,
          mutated: f.mutated,
          line: lineNum,
          column: colNum,
          endLine: lineNum,
          endColumn: colNum + f.original.length,
        });
        idx = line.indexOf(f.original, idx + f.original.length);
      }
    }
  }
  return mutants;
}

/**
 * Scans a Python file for python_op_flip.
 */
function scanPythonFile(filePath: string, kinds: MutantKind[]): Mutant[] {
  if (!kinds.includes('python_op_flip')) return [];
  const source = readFileSync(filePath, 'utf-8');
  const lines = source.split('\n');
  const mutants: Mutant[] = [];

  const pyFlips = [
    { original: '==', mutated: '!=' },
    { original: '!=', mutated: '==' },
    { original: '<=', mutated: '<' },
    { original: '>=', mutated: '>' },
    { original: 'True', mutated: 'False' },
    { original: 'False', mutated: 'True' },
    { original: ' and ', mutated: ' or ' },
    { original: ' or ', mutated: ' and ' },
  ];

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!line) continue;
    const trimmed = line.trim();
    if (trimmed.startsWith('#')) continue; // skip comments

    for (const f of pyFlips) {
      let idx = line.indexOf(f.original);
      while (idx !== -1) {
        const lineNum = i + 1;
        const colNum = idx + 1;
        mutants.push({
          id: generateMutantId(filePath, 'python_op_flip', lineNum, colNum, f.original),
          file: filePath,
          kind: 'python_op_flip',
          original: f.original,
          mutated: f.mutated,
          line: lineNum,
          column: colNum,
          endLine: lineNum,
          endColumn: colNum + f.original.length,
        });
        idx = line.indexOf(f.original, idx + f.original.length);
      }
    }
  }
  return mutants;
}

/**
 * Recursively finds all target files (.ts, .tsx, .js, .mjs, .jsx, .html, .css, .py).
 */
function findTargetFiles(dir: string): string[] {
  const files: string[] = [];
  const ignoredDirs = new Set(['node_modules', 'dist', '.git', '.omega', '__pycache__', '.venv', 'venv']);

  function walk(currentDir: string) {
    const entries = readdirSync(currentDir, { withFileTypes: true });
    for (const entry of entries) {
      const fullPath = resolve(currentDir, entry.name);
      if (entry.isDirectory()) {
        if (!entry.name.startsWith('.') && !ignoredDirs.has(entry.name)) {
          walk(fullPath);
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
  }
  walk(dir);
  return files.sort((a, b) => a.localeCompare(b));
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
  const errors: string[] = [];
  const files = findTargetFiles(targetDir);
  const allMutants: Mutant[] = [];

  for (const file of files) {
    try {
      const ext = extname(file).toLowerCase();
      if (['.ts', '.tsx', '.js', '.mjs', '.jsx'].includes(ext)) {
        allMutants.push(...scanJsTsFile(file, kinds));
      } else if (ext === '.html') {
        allMutants.push(...scanHtmlFile(file, kinds));
      } else if (ext === '.css') {
        allMutants.push(...scanCssFile(file, kinds));
      } else if (ext === '.py') {
        allMutants.push(...scanPythonFile(file, kinds));
      }
    } catch (error) {
      errors.push(`Failed to scan ${file}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  return {
    mutants: allMutants,
    filesScanned: files.length,
    errors,
  };
}

/**
 * Applies a mutant to source code (for testing/execution).
 */
export function applyMutant(source: string, mutant: Mutant): string {
  const lines = source.split('\n');
  const startLine = (mutant.line ?? 1) - 1;
  const endLine = (mutant.endLine ?? mutant.line ?? 1) - 1;

  if (startLine === endLine) {
    const line = lines[startLine] ?? '';
    const startCol = (mutant.column ?? 1) - 1;
    const endCol = mutant.endColumn !== undefined ? mutant.endColumn - 1 : startCol + mutant.original.length;
    const before = line.slice(0, startCol);
    const after = line.slice(endCol);
    lines[startLine] = before + mutant.mutated + after;
  } else {
    const firstLine = lines[startLine] ?? '';
    const lastLine = lines[endLine] ?? '';
    lines.splice(startLine, endLine - startLine + 1, firstLine + mutant.mutated + lastLine);
  }

  return lines.join('\n');
}