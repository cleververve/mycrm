import { fileURLToPath } from 'node:url';

import react from '@vitejs/plugin-react';
import { defineConfig } from 'vitest/config';

// Компонент таблицы подключён из соседнего проекта (file:-зависимость, симлинк).
const datagridDir = fileURLToPath(new URL('../../datagrid', import.meta.url));

export default defineConfig({
  plugins: [react()],
  resolve: {
    // У datagrid свой node_modules с React: без этого в сборке окажутся две копии.
    dedupe: ['react', 'react-dom'],
  },
  server: {
    proxy: {
      '/api': process.env.CRM_API ?? 'http://127.0.0.1:8080',
    },
    fs: { allow: ['.', datagridDir] },
  },
  test: { environment: 'node' },
});
