import { defineConfig } from 'vite';
import { viteSingleFile } from 'vite-plugin-singlefile';
import { strictCspPlugin } from './vite.csp.js';

const isSingleFile = process.env.BUILD_SINGLEFILE === '1';

export default defineConfig({
  base: './',
  plugins: [strictCspPlugin(isSingleFile), ...(isSingleFile ? [viteSingleFile()] : [])],
  build: {
    outDir: isSingleFile ? 'dist-singlefile' : 'dist',
    target: 'es2022',
    chunkSizeWarningLimit: 4000,
    assetsInlineLimit: isSingleFile ? 100000000 : 4096,
  },
  test: {
    environment: 'happy-dom',
  },
});
