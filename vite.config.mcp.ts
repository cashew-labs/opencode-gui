import { defineConfig } from 'vite';
import { resolve } from 'path';

// Builds the stdio MCP server (dist/mcp-server.js) that Copilot and other
// extension-host MCP clients spawn via the opencode.mcp server definition.
export default defineConfig({
  build: {
    lib: {
      entry: resolve(__dirname, 'src/mcp-server.ts'),
      formats: ['cjs'],
      fileName: () => 'mcp-server.js',
    },
    outDir: 'dist',
    rollupOptions: {
      external: [
        'fs', 'node:fs',
        'path', 'node:path',
        'os', 'node:os',
        'crypto', 'node:crypto',
        'stream', 'node:stream',
        'util', 'node:util',
        'events', 'node:events',
        'buffer', 'node:buffer',
        'child_process', 'node:child_process',
        'net', 'node:net',
        'http', 'node:http',
        'https', 'node:https',
        'tls', 'node:tls',
        'zlib', 'node:zlib',
        'url', 'node:url',
        'querystring', 'node:querystring',
        'dns', 'node:dns',
        'timers', 'node:timers',
        'timers/promises', 'node:timers/promises',
        'process', 'node:process',
        'assert', 'node:assert',
        'zod', 'node:zod',
        'zod/v3', 'node:zod/v3',
      ],
      output: {
        entryFileNames: '[name].js',
      },
    },
    sourcemap: true,
    minify: false,
    target: 'node18',
    emptyOutDir: false,
  },
  resolve: {
    conditions: ['node', 'import', 'module', 'default'],
  },
  ssr: {
    noExternal: ['@modelcontextprotocol/sdk'],
  },
});