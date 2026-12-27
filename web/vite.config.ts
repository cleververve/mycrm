import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';

import react from '@vitejs/plugin-react';
import type { Plugin } from 'vite';
import { defineConfig } from 'vitest/config';

// Таблица и графики подключены из соседних проектов (file:-зависимости, симлинки).
const packages = ['datagrid', 'charts'].map((name) => fileURLToPath(new URL(`../../${name}`, import.meta.url)));

/**
 * Рядом с каждым файлом сборки — сжатый: сервер отдаёт готовое (`server/src/web.rs`). Сжимается записанное: в `generateBundle`
 * Vite ещё дописывает код после чужих плагинов.
 */
const gzip: Plugin = {
  name: 'gzip',
  apply: 'build',
  writeBundle({ dir }, bundle) {
    for (const fileName of Object.keys(bundle)) {
      if (/\.(js|css|html|svg)$/.test(fileName)) {
        const path = join(dir!, fileName);
        writeFileSync(`${path}.gz`, gzipSync(readFileSync(path), { level: 9 }));
      }
    }
  },
};

const server = process.env.CRM_API ?? 'http://127.0.0.1:8080';

export default defineConfig({
  plugins: [react(), gzip],
  resolve: {
    // У них свои node_modules с React: без этого в сборке окажутся две копии.
    dedupe: ['react', 'react-dom'],
  },
  server: {
    proxy: {
      // xfwd: сервер видит адрес того, кто вошёл, а не этого компьютера (docs/security.md).
      '/api': { target: server, xfwd: true },
      // Редактор флоу и webhook — у сервера; `/flowman-connection` — страница самой CRM.
      '^/flowman(/|$)': { target: server, xfwd: true },
    },
    // Страницу CRM не показать во фрейме чужого сайта: щелчки по ней можно было бы подставить.
    headers: {
      'Content-Security-Policy': "frame-ancestors 'none'",
      'Referrer-Policy': 'same-origin',
      'X-Content-Type-Options': 'nosniff',
    },
    // Словари лежат в корне проекта: ими пользуется и сервер.
    fs: { allow: ['.', '../locale', ...packages] },
  },
  test: { environment: 'node', setupFiles: ['./src/test/setup.ts'], testTimeout: 15000 },
});
