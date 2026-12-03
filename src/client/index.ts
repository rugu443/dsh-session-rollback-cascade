/**
 * Session rollback + cascade delete, browser half.
 *
 * Two features that used to be separate plugins now share one bundle:
 *
 *  - **rollback** (`rollback-client.ts`) — the per-turn 回退 button, the affected-
 *    file dialog, the turn picker and the marker rendering;
 *  - **session delete** (`session-delete-client.ts`) — the sidebar `⋯` action,
 *    its lineage-preview confirmation dialog and the result toast.
 *
 * They are one bundle because the Host halves share one plugin: deleting a
 * session must also purge the rollback stores keyed by it, and that is only
 * correct when both live in the same package. DSH's `__ModuleLoader__` allocates
 * one fibre per manifest module id, so a package can register exactly one
 * `client.js`; the two halves therefore meet here, where each keeps its own
 * namespace, stylesheet and `apply` — a failure in one cannot blank the other's
 * slot entries.
 *
 * @module dsh-session-rollback-cascade/client
 */

import { applyRollback, inject as rollbackInject } from './rollback-client.ts'
import { applySessionDelete, inject as sessionDeleteInject } from './session-delete-client.ts'

/**
 * Required services: the union of what both halves need.
 *
 * Cordis reads a plain array as a REQUIRED set, so every name here must be
 * provided by the builds this plugin supports — and, unlike the Host half's
 * deferred inject, the client half has no long-lived "wait then register" step
 * that would justify splitting the list. `contextMenus` is the delete half's
 * addition and is declared by the bundle's `dsh.client.inject` in package.json.
 */
export const inject = [...new Set([...rollbackInject, ...sessionDeleteInject])]

/**
 * Apply both halves.
 *
 * Order is deliberate: the rollback half registers first, because a rollback
 * failure must be visible before anything else touches the page. Each half is
 * contained: a throw in one is logged and the other still applies.
 * @param ctx - the plugin's client context.
 */
export function apply(ctx: any): void {
  try {
    applyRollback(ctx)
  } catch (error) {
    console.error('[rollback] client half failed to apply; rollback UI is unavailable', error)
  }
  try {
    applySessionDelete(ctx)
  } catch (error) {
    console.error('[session-delete] client half failed to apply; the delete action is unavailable', error)
  }
}
