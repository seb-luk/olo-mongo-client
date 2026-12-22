import { existsSync } from 'node:fs';
import * as path from 'node:path';
import dts from 'vite-plugin-dts';
import { defineConfig } from 'vitest/config';

const { NX_WORKSPACE_ROOT } = process.env;

// In the monorepo, use the source of the other olo packages. In the standalone repository, use the packages from npm.
const sources: Record<string, string> = {
  'olo-logger': '../olo-logger/src/index.ts',
  'olo-platform': '../olo-platform/src/index.ts',
  'olo-shutdown': '../olo-shutdown/src/index.ts',
};
const alias = Object.entries(sources)
  .map(([name, file]) => [name, path.join(import.meta.dirname, file)] as const)
  .filter(([, file]) => existsSync(file))
  .map(([name, file]) => ({ find: new RegExp(`^${name}$`), replacement: file }));
const olo = /^olo-(logger|platform|shutdown)$/;

export default defineConfig({
  root: import.meta.dirname,
  cacheDir: NX_WORKSPACE_ROOT ? '../../node_modules/.vite/packages/olo-mongo-client' : './node_modules/.vite',
  resolve: { alias },
  plugins: [
    // In the monorepo, tsconfig.build.json reads the built declarations of the other packages, which Nx builds first.
    // Their source would end up outside rootDir. pathsToAliases and the aliases above would turn them into relative paths.
    dts({
      tsconfigPath: path.join(import.meta.dirname, 'tsconfig.build.json'),
      exclude: ['src/**/*.spec.ts'],
      pathsToAliases: false,
      aliasesExclude: [olo],
    }),
  ],
  build: {
    outDir: NX_WORKSPACE_ROOT ? '../../dist/packages/olo-mongo-client' : './dist',
    emptyOutDir: true,
    sourcemap: true,
    target: 'es2022',
    lib: {
      entry: { index: 'src/index.ts' },
      formats: ['es'],
    },
    rolldownOptions: {
      external: [olo, 'mongodb'],
    },
  },
  test: {
    name: 'olo-mongo-client',
    watch: false,
    environment: 'node',
    include: ['src/**/*.spec.ts'],
    coverage: {
      reportsDirectory: NX_WORKSPACE_ROOT ? '../../coverage/packages/olo-mongo-client' : './coverage',
      provider: 'v8',
    },
  },
});
