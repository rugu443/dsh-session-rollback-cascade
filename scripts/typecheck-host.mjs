/**
 * Type-check the DSH-facing host files.
 *
 * The project's own `tsc --noEmit` covers only `src/core` and `tests`. The files
 * below consume DSH and browser APIs, so they are checked here through the
 * compiler API with the same options — and with nothing silenced: a missing
 * module, a wrong identifier or a signature mismatch fails the check.
 *
 * It uses the compiler API rather than spawning `tsc`, so it needs no child
 * process and cannot be blocked by a sandbox that forbids piped stdio.
 *
 * @module dsh-session-rollback-cascade/scripts/typecheck-host
 */

import ts from 'typescript'

/** The plugin's own files that consume DSH and browser APIs. */
const FILES = [
  'src/dsh-types.ts',
  'src/service.ts',
  'src/index.ts',
  'src/invariant.ts',
  'src/session-delete.ts',
  'src/rollback-state-purge.ts',
  'src/client/index.ts',
  'src/client/session-delete-client.ts',
]

const options = {
  target: ts.ScriptTarget.ES2022,
  module: ts.ModuleKind.ESNext,
  moduleResolution: ts.ModuleResolutionKind.Bundler,
  lib: ['lib.es2022.d.ts', 'lib.dom.d.ts', 'lib.dom.iterable.d.ts'],
  strict: true,
  skipLibCheck: true,
  noEmit: true,
  allowImportingTsExtensions: true,
  verbatimModuleSyntax: true,
  types: ['node'],
}

const program = ts.createProgram(FILES, options)
const diagnostics = [
  ...program.getSyntacticDiagnostics(),
  ...program.getSemanticDiagnostics(),
]

if (diagnostics.length === 0) {
  console.log(`typecheck:host OK — ${FILES.join(', ')} (nothing silenced)`)
  process.exit(0)
}

const formatHost = {
  getCanonicalFileName: (fileName) => fileName,
  getCurrentDirectory: () => process.cwd(),
  getNewLine: () => '\n',
}
for (const diagnostic of diagnostics) {
  console.error(ts.formatDiagnostic(diagnostic, formatHost).trim())
}
console.error(`typecheck:host FAILED — ${diagnostics.length} error(s) in ${FILES.join(', ')}`)
process.exit(1)
