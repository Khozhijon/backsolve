/// <reference types="vitest/config" />
import { defineConfig } from 'vite';
import preact from '@preact/preset-vite';

// base is the GitHub Pages project path; overridden for local dev by Vite itself.
export default defineConfig({
  base: process.env.BACKSOLVE_BASE ?? '/backsolve/',
  plugins: [preact()],
  test: {
    environment: 'node',
    include: ['tests/**/*.test.ts'],
  },
});
