import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { defineConfig, type Plugin } from 'vite';

/** 把根目錄的 manifest.json 原樣輸出到 dist/ */
function emitManifest(): Plugin {
  return {
    name: 'emit-manifest',
    generateBundle() {
      this.emitFile({
        type: 'asset',
        fileName: 'manifest.json',
        source: readFileSync(resolve(import.meta.dirname, 'manifest.json'), 'utf-8'),
      });
    },
  };
}

export default defineConfig({
  plugins: [emitManifest()],
  build: {
    outDir: 'dist',
    emptyOutDir: true,
    target: 'es2022',
    // AudioWorklet 模組必須是真實檔案網址，不能被內嵌成 data: URI
    assetsInlineLimit: 0,
    minify: false,
    rollupOptions: {
      input: {
        background: resolve(import.meta.dirname, 'src/background/index.ts'),
        offscreen: resolve(import.meta.dirname, 'offscreen.html'),
        popup: resolve(import.meta.dirname, 'popup.html'),
        notes: resolve(import.meta.dirname, 'notes.html'),
        // 由 background 以 chrome.scripting 注入；必須是不含 import 的單一檔案
        'video-clock-reporter': resolve(import.meta.dirname, 'src/overlay/video-clock-reporter.ts'),
        // 同上：字幕覆蓋層，由 background 注入，必須是單一檔案
        'subtitle-overlay': resolve(import.meta.dirname, 'src/overlay/subtitle-overlay.ts'),
      },
      output: {
        // service worker 與注入腳本以固定檔名引用
        entryFileNames: (chunk) =>
          chunk.name === 'background' || chunk.name === 'video-clock-reporter' || chunk.name === 'subtitle-overlay' ? '[name].js' : 'assets/[name]-[hash].js',
        chunkFileNames: 'assets/[name]-[hash].js',
        assetFileNames: 'assets/[name]-[hash][extname]',
      },
    },
  },
});
