/// <reference types="vitest/config" />
import { defineConfig } from 'vite';
import preact from '@preact/preset-vite';
import { evalSavePlugin } from './tools/eval-save-plugin.ts';
import { noticesPlugin } from './tools/notices-plugin.ts';

// base is the GitHub Pages project path; overridden for local dev by Vite itself.
export default defineConfig({
  base: process.env.BACKSOLVE_BASE ?? '/backsolve/',
  plugins: [preact(), evalSavePlugin(import.meta.dirname), noticesPlugin(import.meta.dirname)],
  test: {
    environment: 'node',
    include: ['tests/**/*.test.ts'],
  },
});
