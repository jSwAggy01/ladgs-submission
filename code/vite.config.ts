import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import { resolve } from 'path';

// `@` maps to ./frontend, mirroring the desktop build's `@` → src/renderer alias,
// so the extracted tool's `@/lib/...`, `@/context/...`, `@/tools/finance/...`
// imports resolve unchanged.
export default defineConfig({
  plugins: [react()],
  resolve: {
    alias: { '@': resolve(__dirname, 'frontend') },
  },
  server: { port: 5173 },
});
