/**
 * Manual runner for the rollback-state purge.
 *
 * `vitest` is the real test entry (`tests/rollback-state-purge.test.ts`), but it
 * starts esbuild through `vite`, which spawns a child process — and the DSH file
 * sandbox forbids that (`EPERM spawn`). This runner covers the same assertions
 * with Node's own harness and its native TypeScript type stripping, so the purge
 * can still be verified inside the sandbox.
 *
 * Run: `node tests/manual/purge.test.mjs`
 *
 * @module dsh-session-rollback-cascade/tests/manual/purge
 */

import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readdirSync, writeFileSync, existsSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { rollbackStateOf } from '../../src/rollback-state-purge.ts'

const SESSION = 'session-abc-123'
/** The UTF-16LE hex key `checkpoints-v2` and `recovery-gaps-v1` use. */
const enc = (id) => Buffer.from(id, 'utf16le').toString('hex')
/** The SHA-256 key `transactions-v1` and `rescues-v1` use. */
const hash = (id) => createHash('sha256').update(id).digest('hex')
let home
const dir = (...p) => join(home, 'storages', 'dsh-rollback', ...p)
const write = (path, text = '{}\n') => { mkdirSync(join(path, '..'), { recursive: true }); writeFileSync(path, text) }
const fresh = () => { home = mkdtempSync(join(tmpdir(), 'purge-')); process.env.DSH_HOME = home }
const cases = []
const test = (name, fn) => cases.push([name, fn])

test('no state -> nothing to do', async () => {
  fresh()
  const s = rollbackStateOf(SESSION)
  assert.equal(s.pending, false)
  assert.equal(s.gaps, 0)
  assert.equal(s.removable, false)
  assert.deepEqual(await s.purge(), [])
})

test('detects a pending transaction', () => {
  fresh()
  write(join(dir('transactions-v1'), hash(SESSION) + '.json'))
  assert.equal(rollbackStateOf(SESSION).pending, true)
  assert.equal(rollbackStateOf(SESSION).removable, true)
})

test('counts recovery gaps', () => {
  fresh()
  const gap = { format: 1, sessionId: SESSION, turn: 3, callId: 'c1', tool: 'write', expectedPath: 'C:/a.txt', reportedPath: 'C:/b.txt', stage: 'result' }
  write(join(dir('recovery-gaps-v1'), 's-' + enc(SESSION) + '.json'), JSON.stringify([gap]) + '\n')
  assert.equal(rollbackStateOf(SESSION).gaps, 1)
})

test('ignores another session', () => {
  fresh()
  write(join(dir('checkpoints-v2', 'sessions'), 's-' + enc('other') + '.jsonl'))
  assert.equal(rollbackStateOf(SESSION).removable, false)
})

test('purges every store and keeps other sessions', async () => {
  fresh()
  const other = 'session-other'
  const mine = [
    join(dir('checkpoints-v2', 'sessions'), 's-' + enc(SESSION) + '.jsonl'),
    join(dir('baselines-v1'), 's-' + enc(SESSION) + '.json'),
    join(dir('recovery-gaps-v1'), 's-' + enc(SESSION) + '.json'),
    join(dir('transactions-v1'), hash(SESSION) + '.json'),
    join(dir('rescues-v1', hash(SESSION)), 'point.json'),
    join(dir('checkpoints-v2'), SESSION + '.jsonl')
  ]
  const kept = [
    join(dir('checkpoints-v2', 'sessions'), 's-' + enc(other) + '.jsonl'),
    join(dir('rescues-v1', hash(other)), 'point.json')
  ]
  for (const f of [...mine, ...kept]) write(f)
  const removed = await rollbackStateOf(SESSION).purge()
  for (const f of mine) assert.equal(existsSync(f), false, 'should be removed: ' + f)
  for (const f of kept) assert.equal(existsSync(f), true, 'should be kept: ' + f)
  assert.ok(removed.length >= mine.length, 'reports removals')
  assert.equal(readdirSync(dir('rescues-v1')).includes(hash(SESSION)), false, 'empty rescue dir removed')
  assert.deepEqual(await rollbackStateOf(SESSION).purge(), [], 'idempotent')
})

let failed = 0
for (const [name, fn] of cases) {
  try { await fn(); console.log('ok   ' + name) }
  catch (e) { failed++; console.log('FAIL ' + name + ' :: ' + e.message) }
}
console.log(failed === 0 ? 'ALL PASS (' + cases.length + ')' : failed + ' FAILED')
process.exit(failed === 0 ? 0 : 1)
