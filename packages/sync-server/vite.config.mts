import { readFileSync } from 'node:fs';
import path from 'node:path';

import { defineConfig } from 'vite';
import type { Plugin } from 'vite';

const pkg = JSON.parse(
  readFileSync(path.resolve(__dirname, 'package.json'), 'utf-8'),
);

const shebangPlugin = (entryFile: string): Plugin => ({
  name: 'sync-server-shebang',
  generateBundle(_options, bundle) {
    const chunk = bundle[entryFile];
    if (chunk?.type === 'chunk' && !chunk.code.startsWith('#!')) {
      chunk.code = `#!/usr/bin/env node\n${chunk.code}`;
    }
  },
});

export default defineConfig({
  ssr: {
    target: 'node',
    // Inline workspace deps that ship as TS source. Anything else
    // (express, better-sqlite3, bcrypt, @actual-app/web, etc.) stays
    // external so Node resolves it at runtime.
    noExternal: ['@actual-app/crdt'],
  },
  build: {
    ssr: true,
    target: 'node22',
    outDir: path.resolve(__dirname, 'build'),
    emptyOutDir: true,
    sourcemap: true,
    minify: false,
    rollupOptions: {
      input: {
        app: path.resolve(__dirname, 'app.ts'),
        'bin/actual-server': path.resolve(__dirname, 'bin/actual-server.ts'),
        'lambda/account': path.resolve(__dirname, 'lambda/account.ts'),
        'lambda/admin': path.resolve(__dirname, 'lambda/admin.ts'),
        'lambda/apiKeys': path.resolve(__dirname, 'lambda/apiKeys.ts'),
        'lambda/corsProxy': path.resolve(__dirname, 'lambda/corsProxy.ts'),
        'lambda/gocardless': path.resolve(__dirname, 'lambda/gocardless.ts'),
        'lambda/health': path.resolve(__dirname, 'lambda/health.ts'),
        'lambda/info': path.resolve(__dirname, 'lambda/info.ts'),
        'lambda/metrics': path.resolve(__dirname, 'lambda/metrics.ts'),
        'lambda/migrate': path.resolve(__dirname, 'lambda/migrate.ts'),
        'lambda/mode': path.resolve(__dirname, 'lambda/mode.ts'),
        'lambda/openid': path.resolve(__dirname, 'lambda/openid.ts'),
        'lambda/pluggyai': path.resolve(__dirname, 'lambda/pluggyai.ts'),
        'lambda/secret': path.resolve(__dirname, 'lambda/secret.ts'),
        'lambda/simplefin': path.resolve(__dirname, 'lambda/simplefin.ts'),
        'lambda/sync': path.resolve(__dirname, 'lambda/sync.ts'),
        'scripts/run-migrations': path.resolve(
          __dirname,
          'src/scripts/run-migrations.ts',
        ),
        'scripts/reset-password': path.resolve(
          __dirname,
          'src/scripts/reset-password.ts',
        ),
        'scripts/disable-openid': path.resolve(
          __dirname,
          'src/scripts/disable-openid.ts',
        ),
        'scripts/enable-openid': path.resolve(
          __dirname,
          'src/scripts/enable-openid.ts',
        ),
        'scripts/health-check': path.resolve(
          __dirname,
          'src/scripts/health-check.ts',
        ),
      },
      output: {
        format: 'esm',
        entryFileNames: '[name].js',
        chunkFileNames: 'chunks/[name]-[hash].js',
      },
    },
  },
  define: {
    __APP_VERSION__: JSON.stringify(pkg.version),
  },
  assetsInclude: ['**/*.sql'],
  plugins: [shebangPlugin('bin/actual-server.js')],
});
