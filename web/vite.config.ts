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
      '/api': process.env.CRM_API ?? 'http://127.0.0.1:8080',
    },
    fs: { allow: ['.', ...packages] },
  },
  test: { environment: 'node' },
});
