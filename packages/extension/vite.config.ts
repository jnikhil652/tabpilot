import { fileURLToPath } from 'node:url';

import { preact } from '@preact/preset-vite';
import { build, defineConfig, type Plugin } from 'vite';

/**
 * Unpacked MV3 build into `dist/`:
 * - public/ copied as-is (manifest.json, managed_schema.json, icons/)
 * - sidepanel.html + offscreen.html with bundled JS/CSS
 * - background.js as one ESM service-worker file
 * - content.js as one classic IIFE (MV3 content scripts are not modules)
 */
const root = fileURLToPath(new URL('.', import.meta.url));

function stripCrossOrigin(): Plugin {
  return {
    name: 'tabpilot-strip-crossorigin',
    transformIndexHtml(html: string): string {
      return html.replace(/\s+crossorigin(?:="[^"]*")?/g, '');
    },
  };
}

async function buildScript(entry: string, fileName: string, format: 'es' | 'iife'): Promise<void> {
  await build({
    configFile: false,
    root,
    publicDir: false,
    logLevel: 'warn',
    build: {
      target: 'chrome116',
      outDir: 'dist',
      emptyOutDir: false,
      sourcemap: true,
      minify: false,
      modulePreload: false,
      rollupOptions: {
        input: entry,
        output: {
          format,
          entryFileNames: fileName,
          inlineDynamicImports: true,
          ...(format === 'iife' ? { name: 'TabPilotContent' } : {}),
        },
      },
    },
  });
}

function emitWorkerAndContent(): Plugin {
  return {
    name: 'tabpilot-mv3-scripts',
    apply: 'build',
    async closeBundle(): Promise<void> {
      await buildScript(
        fileURLToPath(new URL('./src/background/index.ts', import.meta.url)),
        'background.js',
        'es',
      );
      await buildScript(
        fileURLToPath(new URL('./src/content/index.ts', import.meta.url)),
        'content.js',
        'iife',
      );
    },
  };
}

export default defineConfig({
  root,
  base: './',
  publicDir: 'public',
  plugins: [preact(), stripCrossOrigin(), emitWorkerAndContent()],
  build: {
    target: 'chrome116',
    outDir: 'dist',
    emptyOutDir: true,
    sourcemap: true,
    minify: false,
    modulePreload: false,
    assetsInlineLimit: 0,
    rollupOptions: {
      input: {
        sidepanel: fileURLToPath(new URL('./sidepanel.html', import.meta.url)),
        offscreen: fileURLToPath(new URL('./offscreen.html', import.meta.url)),
      },
      output: {
        entryFileNames: 'assets/[name].js',
        chunkFileNames: 'assets/[name]-[hash].js',
        assetFileNames: 'assets/[name][extname]',
      },
    },
  },
});
