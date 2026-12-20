/**
 * Deterministic AST-based TypeScript mutator.
 * Scans TypeScript files and generates structured mutants with stable IDs.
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
  | 'logical_and_or';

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
 * Mutation visitors for each mutant kind.
 */
function createMutationVisitors(sourceFile: ts.SourceFile, source: string, file: string): Record<MutantKind, (node: ts.Node) => Mutant[]> {
  return {
    boundary_lt_lte: (node) => {
      const mutants: Mutant[] = [];
      if (node.kind === ts.SyntaxKind.LessThanToken || node.kind === ts.SyntaxKind.LessThanEqualsToken) {
        const original = node.getText(sourceFile);
        const mutated = original === '<' ? '<=' : '<';
        const { line, column } = getLineAndColumn(source, node.getStart());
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
        const { line, column } = getLineAndColumn(source, node.getStart());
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
        const { line, column } = getLineAndColumn(source, node.getStart());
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
        const { line, column } = getLineAndColumn(source, node.getStart());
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
        const { line, column } = getLineAndColumn(source, node.getStart());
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
        const { line, column } = getLineAndColumn(source, node.getStart());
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
  };
}

/**
 * Scans a single TypeScript file for mutants.
 */
function scanFile(filePath: string, kinds: MutantKind[]): Mutant[] {
  const source = readFileSync(filePath, 'utf-8');
  const sourceFile = ts.createSourceFile(filePath, source, ts.ScriptTarget.Latest, true);
  const visitors = createMutationVisitors(sourceFile, source, filePath);
  const mutants: Mutant[] = [];

  function visit(node: ts.Node): void {
    for (const kind of kinds) {
      const visitor = visitors[kind];
      mutants.push(...visitor(node));
    }
    if (ts.isBinaryExpression(node)) {
      const opToken = node.operatorToken;
      for (const kind of kinds) {
        const visitor = visitors[kind];
        mutants.push(...visitor(opToken));
      }
    }
    ts.forEachChild(node, visit);
  }

  visit(sourceFile);
  return mutants;
}

/**
 * Recursively finds all TypeScript files in a directory.
 */
function findTypeScriptFiles(dir: string): string[] {
  const files: string[] = [];
  function walk(currentDir: string) {
    const entries = readdirSync(currentDir, { withFileTypes: true });
    for (const entry of entries) {
      const fullPath = resolve(currentDir, entry.name);
      if (entry.isDirectory()) {
        if (!entry.name.startsWith('.') && entry.name !== 'node_modules' && entry.name !== 'dist') {
          walk(fullPath);
        }
      } else if (
        extname(entry.name) === '.ts' &&
        !entry.name.endsWith('.d.ts') &&
        !entry.name.endsWith('.test.ts') &&
        !entry.name.endsWith('.spec.ts')
      ) {
        files.push(fullPath);
      }
    }
  }
  walk(dir);
  return files.sort();
}

/**
 * Main entry point: scans a target directory for mutants.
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
  ]
): MutationResult {
  const errors: string[] = [];
  const files = findTypeScriptFiles(targetDir);
  const allMutants: Mutant[] = [];

  for (const file of files) {
    try {
      const mutants = scanFile(file, kinds);
      allMutants.push(...mutants);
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
    // Multi-line mutation (rare for our token-level mutations)
    const firstLine = lines[startLine] ?? '';
    const lastLine = lines[endLine] ?? '';
    lines.splice(startLine, endLine - startLine + 1, firstLine + mutant.mutated + lastLine);
  }

  return lines.join('\n');
}