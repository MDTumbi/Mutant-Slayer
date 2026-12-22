#!/usr/bin/env node
import { spawn } from 'child_process';
import { fileURLToPath } from 'url';
import { dirname, resolve } from 'path';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const rootDir = resolve(__dirname, '..');
const cliPath = resolve(rootDir, 'src', 'cli.ts');

const args = process.argv.slice(2);
const child = spawn('npx', ['tsx', cliPath, ...args], {
  stdio: 'inherit',
  shell: true,
  cwd: rootDir
});

child.on('exit', (code) => {
  process.exit(code ?? 0);
});
