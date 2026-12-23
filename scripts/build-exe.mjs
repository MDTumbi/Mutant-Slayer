import { build } from 'esbuild';
import { execFileSync } from 'child_process';
import fs from 'fs';
import path from 'path';

import { pathToFileURL } from 'url';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

async function main() {
  console.log('Building CLI bundle with esbuild...');
  await build({
    entryPoints: ['src/cli.ts'],
    bundle: true,
    platform: 'node',
    format: 'cjs',
    outfile: 'dist/bundle.cjs',
    external: ['readline/promises'],
    define: {
      'import.meta.url': JSON.stringify(pathToFileURL(path.join(process.cwd(), 'dist', 'data.trie')).href)
    }
  });

  // Ensure dist directory exists
  if (!fs.existsSync('dist')) {
    fs.mkdirSync('dist', { recursive: true });
  }

  console.log('Generating SEA config...');
  const seaConfig = {
    main: 'dist/bundle.cjs',
    output: 'dist/sea-prep.blob',
    disableExperimentalSEAWarning: true,
    useCodeCache: false
  };
  fs.writeFileSync('dist/sea-config.json', JSON.stringify(seaConfig, null, 2));

  console.log('Generating SEA blob...');
  execFileSync(process.execPath, ['--experimental-sea-config', 'dist/sea-config.json'], { stdio: 'inherit' });

  const exeName = process.platform === 'win32' ? 'mutant-slayer.exe' : 'mutant-slayer';
  const targetExePath = path.join('dist', exeName);

  console.log(`Copying node executable to ${targetExePath}...`);
  fs.copyFileSync(process.execPath, targetExePath);

  if (process.platform === 'win32') {
    console.log('Removing code signature on Windows if present...');
    try {
      execFileSync('signtool', ['remove', '/s', targetExePath], { stdio: 'ignore' });
    } catch {
      // signtool might not be available or file might not be signed
    }
  } else if (process.platform === 'darwin') {
    console.log('Removing code signature on macOS...');
    try {
      execFileSync('codesign', ['--remove-signature', targetExePath], { stdio: 'ignore' });
    } catch {
      // ignore
    }
  }

  console.log('Injecting SEA blob using postject...');
  const sentinel = 'NODE_SEA_FUSE_fce680ab2cc467b6e072b8b5df1996b2';
  const postjectPath = path.resolve('node_modules', 'postject', 'dist', 'cli.js');
  execFileSync(process.execPath, [postjectPath, targetExePath, 'NODE_SEA_BLOB', 'dist/sea-prep.blob', '--sentinel-fuse', sentinel], { stdio: 'inherit' });

  console.log('Copying pdfkit fonts/data and unicode-properties data to dist/data...');
  const pdfkitDataSrc = path.join('node_modules', 'pdfkit', 'js', 'data');
  const pdfkitDataDest = path.join('dist', 'data');
  if (fs.existsSync(pdfkitDataSrc)) {
    fs.cpSync(pdfkitDataSrc, pdfkitDataDest, { recursive: true });
  }
  const unicodePropsSrc = path.join('node_modules', 'unicode-properties', 'data.trie');
  const unicodePropsDest = path.join('dist', 'data.trie');
  if (fs.existsSync(unicodePropsSrc)) {
    fs.copyFileSync(unicodePropsSrc, unicodePropsDest);
  }
  // Also copy data.trie into dist/ data directory or cwd if needed
  const unicodePropsDest2 = path.join('dist', 'data', 'data.trie');
  if (fs.existsSync(unicodePropsSrc)) {
    fs.copyFileSync(unicodePropsSrc, unicodePropsDest2);
  }

  console.log('Build standalone executable completed successfully.');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
