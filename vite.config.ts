import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

export default defineConfig({
  root: 'src/frontend',
  server: {
    port: 5173,
    host: true
  },
  plugins: [react()]
});
