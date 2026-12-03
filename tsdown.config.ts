import { defineConfig } from 'tsdown'

/**
 * Self-contained build for the merged bundle.
 *
 * Outputs (matching the runtime contract DSH expects):
 * - lib/index.js, lib/invariant.js  ESM node halves; `@deepseek-ai/*` stays
 *   external (the DSH installation resolves it at runtime).
 * - lib/client.js                   browser half wrapped in the
 *   `window.__ModuleLoader__.load({ id, factory })` registration shell;
 *   `@deepseek-ai/*` and react stay external.
 *
 * The client half is ONE bundle even though it carries two features: DSH's
 * `__ModuleLoader__` allocates a fibre per manifest module id, so a package can
 * only ever register one `client.js` under its own id. The two features meet in
 * `src/client/index.ts`, which applies each half inside its own try/catch.
 */

const PKG_ID = 'dsh-session-rollback-cascade'

export default defineConfig([
  {
    entry: ['src/index.ts', 'src/invariant.ts'],
    outDir: 'lib',
    format: 'esm',
    platform: 'neutral',
    dts: false,
    sourcemap: false,
    deps: { neverBundle: [/^@deepseek-ai\//, /^node:/] },
  },
  {
    entry: { client: 'src/client/index.ts' },
    outDir: 'lib',
    format: 'cjs',
    platform: 'browser',
    dts: false,
    sourcemap: false,
    deps: { neverBundle: [/^@deepseek-ai\//, 'react', 'react-dom'] },
    outputOptions: {
      entryFileNames: '[name].js',
      banner:
        'window.__ModuleLoader__.load({\n' +
        `\tid: ${JSON.stringify(PKG_ID)},\n` +
        '\tfactory: (require) => {\n' +
        '\t\tvar module = { exports: {} };\n' +
        '\t\tvar exports = module.exports;\n' +
        '\t\tObject.defineProperty(exports, Symbol.toStringTag, { value: "Module" });',
      footer:
        '\t\treturn module.exports;\n' +
        '\t}\n' +
        '});',
    },
  },
])
