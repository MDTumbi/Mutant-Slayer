#!/usr/bin/env node
import { spawn } from 'child_process';
import { fileURLToPath } from 'url';
import { resolve, dirname } from 'path';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const rootDir = resolve(__dirname, '..');
const cliTsPath = resolve(rootDir, 'src', 'cli.ts');
const tsxCliPath = resolve(rootDir, 'node_modules', 'tsx', 'dist', 'cli.mjs');

const args = process.argv.slice(2);
const child = spawn(process.execPath, [tsxCliPath, cliTsPath, ...args], {
  stdio: 'inherit',
  cwd: rootDir
});

child.on('exit', (code) => {
  process.exit(code ?? 0);
});
