import { fileURLToPath } from 'node:url';

import react from '@vitejs/plugin-react';
import { defineConfig } from 'vitest/config';

// Таблица и графики подключены из соседних проектов (file:-зависимости, симлинки).
const packages = ['datagrid', 'charts'].map((name) => fileURLToPath(new URL(`../../${name}`, import.meta.url)));

export default defineConfig({
  plugins: [react()],
  resolve: {
    // У них свои node_modules с React: без этого в сборке окажутся две копии.
    dedupe: ['react', 'react-dom'],
  },
  server: {
    proxy: {
      // xfwd: сервер видит адрес того, кто вошёл, а не этого компьютера (docs/security.md).
      '/api': { target: process.env.CRM_API ?? 'http://127.0.0.1:8080', xfwd: true },
    },
    // Страницу CRM не показать во фрейме чужого сайта: щелчки по ней можно было бы подставить.
    headers: {
      'Content-Security-Policy': "frame-ancestors 'none'",
      'Referrer-Policy': 'same-origin',
      'X-Content-Type-Options': 'nosniff',
    },
    fs: { allow: ['.', ...packages] },
  },
  test: { environment: 'node' },
});
