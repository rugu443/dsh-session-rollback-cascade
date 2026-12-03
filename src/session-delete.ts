/**
 * Session-delete-cascade, host half — merged into the rollback bundle.
 *
 * This half used to be a standalone package (`dsh-session-delete-cascade`). It now
 * ships inside the rollback bundle because the two features share one truth: a
 * deleted session must also lose the rollback state that points at it, and that
 * cleanup can only be correct when both halves live in the same plugin.
 *
 * The client reaches this half through an ordinary HTTP route registered on the
 * Connection (`ctx.connection.fetch.register`), not through a Typert Remote
 * namespace: a hand-written bundle cannot mount `ctx.remote.<namespace>` without a
 * generated contribution, while `connection.fetch` is a first-class shipped API and
 * the Connection already authenticates the browser with a signed cookie.
 *
 * The removal runs in an order that keeps every projection consistent:
 *
 *  1. collect the session's subagent lineage (the session plus every
 *     `origin: 'subagent'` descendant, transitively);
 *  2. refuse while ANY session in that lineage still has running work — a live
 *     turn, a running subagent, an owned job, an active reminder — the same
 *     admission the archive path uses;
 *  3. refuse while ANY session in that lineage has a PENDING rollback
 *     transaction. That is the one rollback state that makes the half block model
 *     execution, and deleting the session out from under it would leave files
 *     half-restored with a journal pointing at a conversation that no longer
 *     exists. A recovery gap does NOT block: a gap is a permanent record the user
 *     has no way to clear, so treating it as an obligation would make the session
 *     undeletable forever. Gaps are purged instead (step 9);
 *  4. dispose each live agent in the lineage, deepest first, which drains the
 *     loops and closes their persistence write handles;
 *  5. drop each projection-cache row;
 *  6. delete each durable JSONL log directory (the search index reconciles from
 *     the persistence listing, so its rows disappear with the logs);
 *  7. drop each session from the workspace accounting;
 *  8. purge every rollback store that is keyed by the session id.
 *
 * Lineage follows the durable header fields through subagent-origin sessions only:
 * a fork of a deleted session is an independent conversation, exactly as the
 * archive gate treats it.
 *
 * Steps 4-8 are individually fail-soft (logged, not thrown) so one stubborn
 * derived store cannot leave the durable log behind: the log is the thing the
 * sidebar would otherwise keep showing.
 *
 * @module dsh-session-rollback-cascade/session-delete
 */

import { rm } from 'node:fs/promises'
import { dirname } from 'node:path'
import { rollbackStateOf } from './rollback-state-purge.ts'

/** The route the browser half calls. */
export const DELETE_PATH = '/api/session-delete.delete'

/** A JSON response that is never cached. */
const json = (value: unknown, status = 200): Response =>
  Response.json(value, { status, headers: { 'cache-control': 'no-store' } })

/**
 * Whether one value is usable as a session id: a non-empty, bounded string.
 * @param value - the candidate value.
 * @returns whether it can be treated as a session id.
 */
const isSessionId = (value: unknown): value is string =>
  typeof value === 'string' && value.length > 0 && value.length <= 512

/** Everything one session owns on disk and in derived stores. */
export class SessionDeleteCommands {
  private readonly ctx: any

  /** @param ctx - Host context carrying the registries this plugin coordinates. */
  constructor(ctx: any) {
    this.ctx = ctx
  }

  /**
   * Read one Host service by name.
   *
   * `ctx.get(name)` is the ONLY safe way to reach a service this plugin did not
   * declare in its module-level `inject`: cordis installs a proxy trap that
   * throws `cannot get property "x" without inject` for a plain property read of
   * an undeclared name (`ctx.sessionPersistence`), while `get` resolves straight
   * from the service store and needs no declaration.
   *
   * Declaring these names in `inject` is not an option — an unsatisfied name
   * there parks the WHOLE Host half in "pending" forever, with no apply, no
   * command, no observers and no error anywhere.
   * @param name - the service name.
   * @returns the service, or `undefined` when this build does not provide it.
   */
  private service(name: string): any {
    try {
      return this.ctx.get(name)
    } catch {
      return undefined
    }
  }

  /**
   * Read a service this feature cannot work without, failing loudly when the
   * build does not provide it.
   *
   * A missing `sessionPersistence` or `workspaceRegistry` is not something to
   * paper over: refusing the delete with a code the dialog can show is better
   * than reporting a successful delete that left the log on disk.
   * @param name - the service name.
   * @returns the resolved service.
   */
  private requireService(name: string): any {
    const service = this.service(name)
    if (service === undefined) {
      throw failed(
        'session/delete-unsupported',
        `this DSH build provides no "${name}" service, so the session cannot be deleted`,
        { service: name },
      )
    }
    return service
  }

  /**
   * Delete one session and all of its derived state, including its subagent
   * lineage and the rollback stores that point at it.
   * @param sessionId - the root session identity.
   * @returns the root identity and every session that was deleted with it.
   */
  async delete(sessionId: string): Promise<{ sessionId: string, deletedSessionIds: string[] }> {
    // 0. Resolve the services this deletion cannot proceed without BEFORE
    //    anything is touched. Discovering a missing one halfway through would
    //    mean reporting a successful delete that left data behind.
    const persistence = this.requireService('sessionPersistence')
    const registry = this.requireService('workspaceRegistry')

    // 1. Collect the lineage: the session plus every subagent descendant.
    const lineage = await this.collectLineage(sessionId)

    // 2. Refuse while ANY session in the lineage has running work. The
    //    registry's providers answer the `turn`, `subagent`, `job`, and
    //    `schedule` families themselves; asking them once per session costs
    //    one waterfall each, and a refusal names every offending id so the
    //    caller can stop them all at once.
    const active: Array<{ sessionId: string, activity: unknown[] }> = []
    for (const id of lineage) {
      const activity: unknown[] = await this.ctx.waterfall(
        'workspace/session-activity',
        { sessionId: id },
        () => Promise.resolve([]),
      )
      if (activity.length > 0) active.push({ sessionId: id, activity })
    }
    if (active.length > 0) {
      throw failed(
        'session/delete-active',
        `session "${sessionId}" still has running work in its lineage; stop it before deleting`,
        { sessionId, active },
      )
    }

    // 3. Refuse while ANY session in the lineage has a pending rollback
    //    transaction. That is the one rollback state that blocks model execution:
    //    a transaction journal on disk means files were already rewritten and the
    //    marker was not yet committed. Deleting the session now would leave those
    //    files half-restored with no conversation left to explain them, so the
    //    user is sent to `/rollback retry` or `/rollback abort` first.
    //
    //    A recovery gap deliberately does NOT block. It is a permanent record of a
    //    path mismatch, it is never pruned, and no user-facing command clears it —
    //    treating it as an obligation would make the session undeletable forever.
    //    It is purged in step 8 instead.
    //
    //    Reported in the same shape as the activity refusal so the dialog can
    //    explain it without a second code path.
    const pending: Array<{ sessionId: string, rollback: ReturnType<typeof rollbackStateOf> }> = []
    for (const id of lineage) {
      const state = rollbackStateOf(id)
      if (state.pending) {
        pending.push({ sessionId: id, rollback: state })
      }
    }
    if (pending.length > 0) {
      throw failed(
        'session/delete-rollback-pending',
        `session "${sessionId}" has a pending rollback transaction; run /rollback retry or /rollback abort before deleting`,
        { sessionId, pending },
      )
    }

    // 4. Resolve every header before anything is removed: the persistence
    //    `locate` needs each header's `cwd` to name its log directory.
    const headers = new Map<string, any>()
    for (const id of lineage) headers.set(id, await this.readHeader(id))

    // 5. Take each live session out of the runtime entirely, deepest first, so
    //    no settlement can arrive after the parent's log is gone.
    //
    //    This step is what keeps a deleted-but-open session from lingering as a
    //    phantom row: DSH's session list merges every LIVE session with the
    //    persisted ones, so deleting the log alone leaves an open conversation
    //    listed — and, once it is also detached from workspace accounting, it
    //    shows up under "Ungrouped". Closing the conversation in the UI does not
    //    help either: the browser half only tears down its own event stream and
    //    never asks the Host to release the session.
    for (const id of [...lineage].reverse()) {
      await this.releaseLive(id)
    }

    // 6. Drop the projection-cache rows. The domain table is in-memory state
    //    shared with every reader, so each delete takes effect synchronously.
    try {
      const cache = this.service('sessionProjectionCache')
      if (cache !== undefined) {
        const table = cache.requireTable()
        for (const id of lineage) await table.delete(id)
      }
    } catch (error) {
      this.ctx.logger.warn(
        `session-delete: clearing the projection cache for the "${sessionId}" lineage failed: ${String(error)}`,
      )
    }

    // 7. Delete each durable log directory. `locate` names the current
    //    generation's file; the session directory is its parent.
    for (const id of lineage) {
      try {
        const logPath = persistence.locate(headers.get(id)).path
        await rm(dirname(logPath), { recursive: true, force: true })
      } catch (error) {
        this.ctx.logger.warn(
          `session-delete: removing the log directory for "${id}" failed: ${String(error)}`,
        )
      }
    }

    // Drop each session from the workspace accounting.
    for (const id of lineage) {
      for (const entity of [...registry.entities.values()] as any[]) {
        if (!entity.record.sessionIds.includes(id)) continue
        try {
          await entity.detachSession(id)
        } catch (error) {
          this.ctx.logger.warn(
            `session-delete: detaching "${id}" from workspace "${entity.id}" failed: ${String(error)}`,
          )
        }
      }
      if (registry.archivedSessionIds.includes(id)) {
        await registry.unarchiveSession(id).catch((error: unknown) => {
          this.ctx.logger.warn(`session-delete: unarchiving "${id}" failed: ${String(error)}`)
        })
      }
      if (registry.pinnedSessionIds.includes(id)) {
        await registry.unpinSession(id).catch((error: unknown) => {
          this.ctx.logger.warn(`session-delete: unpinning "${id}" failed: ${String(error)}`)
        })
      }
    }

    // 8. Purge the rollback stores. This is the reason the two halves are one
    //    plugin: without it a deleted session leaves checkpoints, baselines,
    //    rescue points and — worst — recovery gaps that block every future
    //    rollback crossing the gap's turn, pointing at a session that no longer
    //    exists and that no UI can reach to clear.
    for (const id of lineage) {
      try {
        await rollbackStateOf(id).purge()
      } catch (error) {
        this.ctx.logger.warn(
          `session-delete: purging the rollback stores for "${id}" failed: ${String(error)}`,
        )
      }
    }

    return { sessionId, deletedSessionIds: lineage }
  }

  /**
   * Take one session out of the runtime, so it stops being listed and stops
   * publishing. A session that was opened during this app run is LIVE: DSH
   * promotes it on first history read, keeps it in the session store, and never
   * evicts it, and the persisted-session deletion alone would leave it visible.
   *
   * DSH publishes no per-session removal API, so this reproduces the steps the
   * Agent factory's own teardown takes, in its own order:
   *
   *   1. `cancel({ kind: 'disposed' })` — the same cause the factory uses;
   *   2. `whenIdle()` — let the loop drain;
   *   3. `scope.dispose()` — unwind the agent-scoped registrations;
   *   4. close the persistence write handle — this is what releases the session
   *      directory's kernel write lock, so the log directory is removable
   *      afterwards. Without it the directory can stay locked on Windows and the
   *      delete silently leaves the log behind;
   *   5. remove the agent registration;
   *   6. remove the session registration, which emits `session/disposed` and is
   *      what the Session Controller forwards to the browser as
   *      `api-session/removed`, so the row leaves the sidebar immediately.
   *
   * Every step is feature-detected and idempotent, and each is independently
   * contained: a partially live session still gets its durable data removed by
   * the caller.
   * @param sessionId - the session to take out of the runtime.
   */
  async releaseLive(sessionId: string): Promise<void> {
    const agents = this.service('agents')
    const sessions = this.service('sessions')

    const agent = agents?.get(sessionId)
    if (agent !== undefined) {
      try {
        agent.cancel({ kind: 'disposed' })
      } catch (error) {
        this.ctx.logger.warn(
          `session-delete: cancelling the live agent for "${sessionId}" failed: ${String(error)}`,
        )
      }
      try {
        await agent.whenIdle?.()
      } catch (error) {
        this.ctx.logger.warn(
          `session-delete: waiting for the live agent "${sessionId}" to go idle failed: ${String(error)}`,
        )
      }
      try {
        await agent.scope?.dispose?.()
      } catch (error) {
        this.ctx.logger.warn(
          `session-delete: disposing the agent scope for "${sessionId}" failed: ${String(error)}`,
        )
      }
      await this.closeWriteHandle(sessionId)
      try {
        const entry = agents.store?.get?.(sessionId)
        if (entry === undefined) {
          this.ctx.logger.warn(
            `session-delete: could not unregister the live agent "${sessionId}" — the agent store no longer exposes its entry; the registration will be reclaimed when the app restarts`,
          )
        } else {
          entry.detach?.()
        }
      } catch (error) {
        this.ctx.logger.warn(
          `session-delete: unregistering the agent for "${sessionId}" failed: ${String(error)}`,
        )
      }
    }

    if (sessions?.get?.(sessionId) !== undefined) {
      try {
        const entry = sessions.store?.get?.(sessionId)
        if (entry === undefined) {
          // This is the regression that would recreate the phantom row: the
          // session stays live, so the list keeps merging it and, once the
          // workspace accounting below drops it, it lands under "Ungrouped".
          this.ctx.logger.warn(
            `session-delete: could not unregister the live session "${sessionId}" — the session store no longer exposes its entry, so it may keep appearing in the sidebar until the app restarts`,
          )
        } else {
          entry.detach?.()
        }
      } catch (error) {
        this.ctx.logger.warn(
          `session-delete: unregistering the session "${sessionId}" failed: ${String(error)}`,
        )
      }
    }
  }

  /**
   * Close one session's persistence write handle, if it holds one.
   *
   * The handle owns the session directory's kernel write lock and the buffered
   * writer chain. `close()` drains the buffer, releases that lock, and frees the
   * in-process write claim; deleting the log directory before this leaves the
   * lock descriptor open, which on Windows keeps the directory from being
   * removed and silently strands the log — the exact thing this plugin exists to
   * delete.
   *
   * The handle lives in the JSONL backend's write-handle map, keyed by session
   * id. Both it and the backend are private to `@deepseek-ai/dsh-session-persistence-jsonl`,
   * so every hop is feature-detected.
   * @param sessionId - the session whose write handle is closed.
   */
  async closeWriteHandle(sessionId: string): Promise<void> {
    let handle: any
    try {
      handle = this.service('sessionPersistence')?.tracker?.writers?.get?.(sessionId)
    } catch (error) {
      this.ctx.logger.warn(
        `session-delete: could not reach the persistence write handle for "${sessionId}": ${String(error)}`,
      )
      return
    }
    if (handle === undefined || handle === null) return
    if (typeof handle.close !== 'function') {
      this.ctx.logger.warn(
        `session-delete: the persistence write handle for "${sessionId}" exposes no close(); the log directory may stay locked`,
      )
      return
    }
    try {
      await handle.close()
    } catch (error) {
      this.ctx.logger.warn(
        `session-delete: closing the persistence write handle for "${sessionId}" failed: ${String(error)}`,
      )
    }
  }

  /**
   * Collect the session plus every subagent descendant, in stable pre-order.
   *
   * Lineage is read from the durable headers, not from the live Subagent
   * runtime's catalog projection, so a lineage is still complete when an
   * intermediate session is unreadable or its catalog was never registered.
   * Only `origin: 'subagent'` children count: a fork is an independent
   * conversation and survives, exactly as the archive gate treats it.
   * @param sessionId - the root session identity.
   * @returns the lineage's session ids.
   */
  async collectLineage(sessionId: string): Promise<string[]> {
    const childrenOf = await this.childrenByParent()
    const lineage: string[] = [sessionId]
    const visited = new Set<string>([sessionId])
    const queue: string[] = [sessionId]
    while (queue.length > 0) {
      const current = queue.shift() as string
      for (const child of childrenOf.get(current) ?? []) {
        if (visited.has(child)) continue
        visited.add(child)
        lineage.push(child)
        queue.push(child)
      }
    }
    return lineage
  }

  /**
   * Build the subagent child map from every durable and live header.
   * @returns each parent session id mapped to its subagent children's ids.
   */
  async childrenByParent(): Promise<Map<string, string[]>> {
    const childrenOf = new Map<string, string[]>()
    for (const header of await this.listHeaders()) {
      if (header.origin !== 'subagent') continue
      if (header.parentSession === undefined) continue
      const siblings = childrenOf.get(header.parentSession)
      if (siblings === undefined) childrenOf.set(header.parentSession, [header.id])
      else siblings.push(header.id)
    }
    return childrenOf
  }

  /**
   * Every session header this process can see: the durable listing plus the
   * live store, so a lineage that includes an unmaterialized session is still
   * complete.
   * @returns the headers, live entries preferred over stored snapshots.
   */
  async listHeaders(): Promise<any[]> {
    const headers: any[] = []
    const seen = new Set<string>()
    for (const session of this.service('sessions')?.list() ?? []) {
      if (seen.has(session.id)) continue
      seen.add(session.id)
      headers.push(session.header)
    }
    for (const snapshot of await this.requireService('sessionPersistence').list()) {
      if (seen.has(snapshot.header.id)) continue
      seen.add(snapshot.header.id)
      headers.push(snapshot.header)
    }
    return headers
  }

  /**
   * Read one session header from the live store or the durable listing, so the
   * project directory that owns its log can be resolved.
   * @param sessionId - session identity.
   * @returns the session header.
   */
  async readHeader(sessionId: string): Promise<any> {
    const live = this.service('sessions')?.get(sessionId)
    if (live !== undefined) return live.header
    const snapshots = await this.requireService('sessionPersistence').list()
    const header = snapshots.find((snapshot: any) => snapshot.header.id === sessionId)?.header
    if (header === undefined) {
      throw failed('session/not-found', `session "${sessionId}" is not live and has no stored log`, {
        sessionId,
      })
    }
    return header
  }
}

/**
 * Build a tagged failure the route turns into a status code and a JSON body.
 * @param code - stable failure code.
 * @param message - the human diagnostic.
 * @param details - structured payload for the caller.
 * @returns the tagged error.
 */
function failed(code: string, message: string, details: unknown): Error {
  const error = new Error(message) as Error & { code: string, details: unknown }
  error.code = code
  error.details = details
  return error
}

/** The HTTP status one failure code maps to. */
const STATUS_OF: Record<string, number> = {
  'session/not-found': 404,
  'session/delete-active': 409,
  'session/delete-rollback-pending': 409,
  'session/delete-unsupported': 501,
}

/**
 * Register the delete route on the Connection.
 *
 * **The Connection is reached through a DEFERRED inject, not `ctx.get`.**
 * `ctx.get(name)` only resolves a service whose name appears in the calling
 * fiber's own inject table: cordis 4 builds that table from `inject`, and
 * `_getImpl` keys the store by it. Asking for a name that is not declared there
 * returns `undefined` forever, even after the provider becomes active — which is
 * exactly how this route silently failed to register (the sidebar action got an
 * HTTP 404), while the rollback half, whose services ARE declared, kept working.
 *
 * The merged bundle's module-level `inject` stays the rollback half's set, because
 * a name no build provides parks the WHOLE host half in "pending" forever — no
 * apply, no command, no observers, no error. `ctx.inject([...])` is the way out:
 * it declares the dependency for this fibre alone, waits for it without blocking
 * the plugin, and runs the callback once the provider is active.
 * @param ctx - Host context.
 */
export function applySessionDelete(ctx: any): void {
  const commands = new SessionDeleteCommands(ctx)

  ctx.inject(['connection'], (scope: any) => {
    const connection = scope.get?.('connection') ?? scope.connection
    if (connection === undefined || typeof connection.fetch?.register !== 'function') {
      ctx.logger.warn(
        'session-delete: the resolved Connection exposes no fetch.register, so the delete route is not registered; the sidebar action will fail',
      )
      return
    }

    scope.effect(() => connection.fetch.register({
      path: DELETE_PATH,
      methods: ['POST'],
      requestBody: 'buffered',
      fetch: async (request: any) => {
        let body: any
        try {
          body = await request.json()
        } catch {
          return json({ error: 'bad request' }, 400)
        }
        const sessionId = body?.sessionId
        if (!isSessionId(sessionId)) return json({ error: 'bad request' }, 400)
        try {
          return json(await commands.delete(sessionId))
        } catch (error: any) {
          const code = typeof error?.code === 'string' ? error.code : 'session/delete-failed'
          ctx.logger.warn(`session-delete: deleting "${sessionId}" failed: ${String(error)}`)
          return json(
            {
              error: code,
              message: error instanceof Error ? error.message : String(error),
              ...(error?.details === undefined ? {} : { details: error.details }),
            },
            STATUS_OF[code] ?? 500,
          )
        }
      },
    }), 'session-delete: delete route')
  })
}
