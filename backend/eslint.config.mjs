import js from '@eslint/js';
import tseslint from 'typescript-eslint';

export default tseslint.config(
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    ignores: ['dist/**', 'node_modules/**'],
  },
  {
    files: ['src/domain/**/*.ts'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          paths: [
            { name: 'express', message: 'Domain must stay framework-agnostic (ARCH-2).' },
            { name: 'pg', message: 'Domain must not import DB drivers (ARCH-2).' },
            { name: 'fs', message: 'Domain must not perform file I/O (ARCH-2).' },
            { name: 'node:fs', message: 'Domain must not perform file I/O (ARCH-2).' },
            { name: 'http', message: 'Domain must not import http (ARCH-2).' },
            { name: 'node:http', message: 'Domain must not import http (ARCH-2).' },
            { name: 'timers', message: 'Domain must not import timers (ARCH-2).' },
            { name: 'node:timers', message: 'Domain must not import timers (ARCH-2).' },
            { name: 'pino', message: 'Domain must not import logger (ARCH-2).' },
            { name: 'zod', message: 'Domain must stay free of transport validation libs (ARCH-2).' },
          ],
          patterns: [
            { group: ['../persistence/*', '../persistence'], message: 'Domain cannot depend on persistence (ARCH-2).' },
            { group: ['../transport/*', '../transport'], message: 'Domain cannot depend on transport (ARCH-2).' },
            { group: ['../controller/*', '../controller'], message: 'Domain cannot depend on controller (ARCH-2).' },
            { group: ['../application/*', '../application'], message: 'Domain cannot depend on application (ARCH-2).' },
          ],
        },
      ],
    },
  },
  {
    rules: {
      '@typescript-eslint/no-unused-vars': ['error', { argsIgnorePattern: '^_' }],
    },
  }
);
