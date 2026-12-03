/**
 * Rollback state purge — the piece that makes the merge worth it.
 *
 * Every durable store the rollback half writes is keyed by session id, and none
 * of them is reachable once the session's log is gone: the sidebar lists no such
 * session, so no UI can offer the retry/abort/rescue commands that would clear
 * them. Left behind, they are at best dead weight and at worst a permanent trap —
 * a recovery gap refuses every rollback that crosses its turn, and
 * `recovery-gap-store` never ages or prunes a record.
 *
 * The stores, and the key each one uses (the encodings differ per store and are
 * reproduced here rather than imported, because importing them would mean
 * exporting private helpers from modules that own their own invariants):
 *
 * | store | key |
 * |---|---|
 * | `checkpoints-v2/sessions/s-<hex>.jsonl` | UTF-16LE hex of the session id |
 * | `checkpoints-v2/<sanitized>.jsonl` (legacy) | id with path characters replaced |
 * | `baselines-v1/s-<hex>.json` | UTF-16LE hex |
 * | `recovery-gaps-v1/s-<hex>.json` | UTF-16LE hex |
 * | `transactions-v1/<sha256>.json` | SHA-256 hex |
 * | `rescues-v1/<sha256>/<sha256>.json` | SHA-256 hex directory |
 *
 * @module dsh-session-rollback-cascade/rollback-state-purge
 */

import { createHash } from 'node:crypto'
import { existsSync, readdirSync, rmSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { loadRecoveryGaps } from './recovery-gap-store.ts'
import { transactionFile } from './transaction-store.ts'

/** The `storages` subtree every rollback store lives under. */
function storageRoot(): string {
  const home = process.env.DSH_HOME?.trim() || join(homedir(), '.dsh')
  return join(home, 'storages', 'dsh-rollback')
}

/** UTF-16LE hex — the key shape `checkpoints-v2` and `recovery-gaps-v1` use. */
function encodedId(sessionId: string): string {
  return Buffer.from(sessionId, 'utf16le').toString('hex')
}

/** SHA-256 hex — the key shape `transactions-v1` and `rescues-v1` use. */
function hashedId(sessionId: string): string {
  return createHash('sha256').update(sessionId).digest('hex')
}

/** What one session still owes the rollback half. */
export interface RollbackObligation {
  /** A transaction is on disk: the rollback half blocks model execution on it. */
  pending: boolean
  /**
   * How many recovery gaps name this session. Informational only — a gap never
   * blocks a delete, because no user-facing command can clear one.
   */
  gaps: number
  /** Whether anything at all would be removed by {@link RollbackObligation.purge}. */
  removable: boolean
  /** Remove every store this session owns. Returns the paths that were removed. */
  purge: () => Promise<string[]>
}

/**
 * Read one session's rollback obligation without modifying anything.
 *
 * Every probe is fail-soft: an unreadable store is reported as "nothing owed"
 * rather than throwing, because this runs inside a delete that must not be
 * blocked by a corrupt sidecar — the purge below removes the file regardless, so
 * a corrupt store is exactly the case where deleting is most desirable.
 * @param sessionId - the session to inspect.
 * @returns the obligation, with the purge bound to the same id.
 */
export function rollbackStateOf(sessionId: string): RollbackObligation {
  const root = storageRoot()
  let pending = false
  try {
    pending = existsSync(transactionFile(sessionId))
  } catch {
    pending = false
  }

  let gaps = 0
  try {
    gaps = loadRecoveryGaps(sessionId).length
  } catch {
    // A corrupt gap store still gets removed below; it just cannot be counted.
    gaps = 0
  }

  const paths = pathsOf(root, sessionId)
  const removable = pending || gaps > 0 || paths.some(path => existsSync(path))

  return {
    pending,
    gaps,
    removable,
    purge: async () => {
      const removed: string[] = []
      for (const path of pathsOf(root, sessionId)) {
        try {
          if (!existsSync(path)) continue
          rmSync(path, { recursive: true, force: true })
          removed.push(path)
        } catch {
          // Fail-soft by design: the caller reports what it could remove and the
          // log directory removal — the thing the sidebar shows — has already
          // happened by this point.
        }
      }
      // An empty rescue directory is left behind by the file loop above only when
      // it was empty to begin with; remove it so no empty shell outlives the
      // session.
      try {
        const rescueDir = join(root, 'rescues-v1', hashedId(sessionId))
        if (existsSync(rescueDir) && statSync(rescueDir).isDirectory() && readdirSync(rescueDir).length === 0) {
          rmSync(rescueDir, { recursive: true, force: true })
          removed.push(rescueDir)
        }
      } catch {
        // Same containment as above.
      }
      return removed
    },
  }
}

/**
 * Every path one session can own across the rollback stores.
 * @param root - the `storages/dsh-rollback` root.
 * @param sessionId - the session whose paths are wanted.
 * @returns the candidate paths, existing or not.
 */
function pathsOf(root: string, sessionId: string): string[] {
  const hex = encodedId(sessionId)
  const hashed = hashedId(sessionId)
  return [
    join(root, 'checkpoints-v2', 'sessions', `s-${hex}.jsonl`),
    // The legacy layout wrote a sanitized id straight into the store root; it is
    // still read by the checkpoint loader, so it is still removed here.
    join(root, 'checkpoints-v2', `${sessionId.replace(/[\\/:*?"<>|]/g, '_')}.jsonl`),
    join(root, 'baselines-v1', `s-${hex}.json`),
    join(root, 'recovery-gaps-v1', `s-${hex}.json`),
    join(root, 'transactions-v1', `${hashed}.json`),
    join(root, 'rescues-v1', hashed),
  ]
}
