import { defineConfig } from 'vite';
import { viteSingleFile } from 'vite-plugin-singlefile';
import fs from 'node:fs';
import path from 'node:path';
import { strictCspPlugin } from './vite.csp.js';

const isSingleFile = process.env.BUILD_SINGLEFILE === '1';
const outDirName = isSingleFile ? 'dist-jw-singlefile' : 'dist-jw';

export default defineConfig({
  base: './',
  publicDir: 'public-jw',
  plugins: [
    strictCspPlugin(isSingleFile),
    ...(isSingleFile ? [viteSingleFile()] : []),
    {
      name: 'rename-jw-html-to-index',
      closeBundle() {
        const outDir = path.resolve(import.meta.dirname, outDirName);
        const src = path.join(outDir, 'jw.html');
        const dest = path.join(outDir, 'index.html');
        if (fs.existsSync(src)) {
          fs.renameSync(src, dest);
        }
      },
    },
  ],
  build: {
    outDir: outDirName,
    target: 'es2022',
    chunkSizeWarningLimit: 4000,
    assetsInlineLimit: isSingleFile ? 100000000 : 4096,
    rollupOptions: {
      input: path.resolve(import.meta.dirname, 'jw.html'),
    },
  },
});
