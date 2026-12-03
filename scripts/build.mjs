import { copyFile, mkdir } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const root = fileURLToPath(new URL('../', import.meta.url));
const output = resolve(root, 'dist/server');
await mkdir(output, { recursive: true });
await build({
  absWorkingDir: root,
  entryPoints: ['src/worker.mjs'],
  outfile: resolve(output, 'index.js'),
  bundle: true,
  target: 'es2022',
  format: 'esm',
  platform: 'browser',
  loader: { '.html': 'text', '.css': 'text' },
  plugins: [{
    name: 'dashboard-client-asset',
    setup(builder) {
      builder.onLoad({ filter: /[\\/]public[\\/]app\.js$/ }, async ({ path }) => {
        const { readFile } = await import('node:fs/promises');
        return { contents: await readFile(path, 'utf8'), loader: 'text' };
      });
    },
  }],
});
const manifestDirectory = resolve(root, 'dist/.openai');
await mkdir(manifestDirectory, { recursive: true });
await copyFile(resolve(root, '.openai/hosting.json'), resolve(manifestDirectory, 'hosting.json'));
console.log('Built dist/server/index.js');
