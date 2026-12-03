import { Buffer as Buffer$1 } from "node:buffer";
import { lstat, open, readFile, realpath, rename, rm, stat, unlink } from "node:fs/promises";
import { dirname, isAbsolute, join, normalize } from "node:path";
import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, readdirSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import { homedir } from "node:os";
function record(value) {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}
function validateRef(value) {
	if (!record(value) || typeof value.attachmentId !== "string" || value.attachmentId.trim().length === 0 || typeof value.name !== "string" || typeof value.bytes !== "number" || !Number.isSafeInteger(value.bytes) || value.bytes < 0) throw new Error("Invalid authoritative file attachment reference");
	if (value.bytes > 8388608) throw new Error("File attachment exceeds the 8 MiB export limit");
}
/**
* Export only a file in the first user message of the requested authoritative
* turn envelope. Caller input is an identity, never a reference or host path.
* Provider integrity failures and cancellation propagate unchanged.
*/
async function exportTurnFile(ctx, session, turn, attachmentId, signal) {
	if (!Number.isSafeInteger(turn) || turn <= 0) throw new Error("Turn must be a positive safe integer");
	if (typeof attachmentId !== "string" || attachmentId.trim().length === 0) throw new Error("Attachment id must be nonempty");
	signal?.throwIfAborted();
	const events = [...session.snapshotEvents()].sort((a, b) => a.seq - b.seq);
	const start = events.findIndex((event) => event.type === "turn/start" && event.data.turn === turn);
	if (start < 0) throw new Error("Unknown turn");
	let candidate;
	for (let index = start + 1; index < events.length; index++) {
		const event = events[index];
		if (event.type === "turn/end" || event.type === "turn/start") break;
		if (event.type !== "user/message") continue;
		const content = event.data.content;
		if (Array.isArray(content)) candidate = content.find((block) => record(block) && block.type === "file" && record(block.attachment) && block.attachment.attachmentId === attachmentId)?.attachment;
		break;
	}
	if (candidate === void 0) throw new Error("File attachment not found in this turn");
	validateRef(candidate);
	const ref = {
		attachmentId: candidate.attachmentId,
		name: candidate.name,
		bytes: candidate.bytes
	};
	signal?.throwIfAborted();
	const chunks = [];
	let bytes = 0;
	for await (const chunk of ctx.attachments.readFileStream(ref, signal)) {
		signal?.throwIfAborted();
		if (!(chunk instanceof Uint8Array)) throw new Error("Invalid file attachment stream chunk");
		if (chunk.byteLength > 8388608 - bytes) throw new Error("File attachment stream exceeds the 8 MiB export limit");
		if (chunk.byteLength > ref.bytes - bytes) throw new Error("File attachment byte count mismatch");
		bytes += chunk.byteLength;
		if (chunk.byteLength > 0) chunks.push(Buffer$1.from(chunk));
	}
	signal?.throwIfAborted();
	if (bytes !== ref.bytes) throw new Error("File attachment byte count mismatch");
	const data = Buffer$1.concat(chunks, bytes).toString("base64");
	signal?.throwIfAborted();
	return {
		name: ref.name,
		bytes,
		data
	};
}
//#endregion
//#region src/log.ts
/**
* Render the values after the message into the single string a logger takes.
*
* Errors keep their stack when there is one: the observer-failure reports exist to
* explain WHY something was contained, and the stack is most of that answer.
* @param rest - the values to append.
* @returns a leading-space-joined suffix, or the empty string.
*/
function describe(rest) {
	if (rest.length === 0) return "";
	return " " + rest.map((value) => {
		if (value instanceof Error) return value.stack ?? `${value.name}: ${value.message}`;
		if (typeof value === "string") return value;
		try {
			return JSON.stringify(value);
		} catch {
			return String(value);
		}
	}).join(" ");
}
/**
* Report one diagnostic through the framework's logger, or the console.
*
* The message is a single string on purpose: a logger's parameter list is not
* promised to look like `console`'s, and formatting here keeps the two call sites
* (and any future one) identical.
* @param carrier - whatever holds the logger: usually the plugin's context.
* @param level - severity to report at.
* @param message - the message, already prefixed with the plugin's name.
* @param rest - extra values, appended as one string.
*/
function diagnose(carrier, level, message, ...rest) {
	const line = message + describe(rest);
	const logger = carrier?.logger;
	const write = logger?.[level];
	if (typeof write === "function") try {
		write.call(logger, line);
		return;
	} catch {}
	(level === "error" ? console.error : level === "warn" ? console.warn : console.info)(line);
}
//#endregion
//#region src/core/literal-edit.ts
/** How much of the file decides the dominant line-ending style. */
const LINE_ENDING_SAMPLE_BYTES = 4096;
/**
* Collapse CRLF to LF — the canonical in-memory form every edit and diff basis
* uses. Lone `\r` bytes (not followed by `\n`) are left untouched.
* @param content - decoded text in whatever style the file had.
* @returns the text with every `\r\n` pair replaced by `\n`.
*/
function normalizeLineEndings(content) {
	return content.replaceAll("\r\n", "\n");
}
/**
* Detect the dominant line-ending style from the head of the file, so a write-back
* can restore it.
* @param raw - decoded text as read.
* @returns `CRLF` when it outnumbers bare LF, else `LF`.
*/
function detectLineEndings(raw) {
	const sample = raw.slice(0, LINE_ENDING_SAMPLE_BYTES);
	const crlfCount = sample.split("\r\n").length - 1;
	return crlfCount > sample.split("\n").length - 1 - crlfCount ? "CRLF" : "LF";
}
/**
* Convert normalized content back to the style detected at read time.
* @param content - the normalized (edited) text.
* @param lineEndings - the original file's style.
* @returns the text in the original file's line-ending style.
*/
function restoreLineEndings(content, lineEndings) {
	return lineEndings === "LF" ? content : normalizeLineEndings(content).split("\n").join("\r\n");
}
/**
* Count occurrences of a needle, scanning forward past each match (the provider's
* counting rule, which never counts overlapping matches).
* @param content - haystack.
* @param needle - non-empty needle.
* @returns the number of occurrences.
*/
function countOccurrences(content, needle) {
	let count = 0;
	let index = 0;
	while (true) {
		const found = content.indexOf(needle, index);
		if (found === -1) return count;
		count += 1;
		index = found + needle.length;
	}
}
/**
* Apply one literal replacement, reproducing the provider's checks and wording.
* @param content - current content, already line-ending normalized.
* @param oldString - literal text to find; CRLF inside it is normalized first.
* @param newString - literal replacement; normalized the same way.
* @param replaceAll - replace every match instead of requiring exactly one.
* @param displayPath - caller-facing path used in the failure messages.
* @returns the edited content, or the failure to raise.
*/
function applyLiteralEdit(content, oldString, newString, replaceAll, displayPath) {
	const oldNorm = normalizeLineEndings(oldString);
	if (oldNorm.length === 0) return {
		ok: false,
		code: "FS_EDIT_NOT_FOUND",
		message: "old_string must be a non-empty string"
	};
	const newNorm = normalizeLineEndings(newString);
	const replacements = countOccurrences(content, oldNorm);
	if (replacements === 0) return {
		ok: false,
		code: "FS_EDIT_NOT_FOUND",
		message: `old_string was not found in "${displayPath}"`
	};
	if (!replaceAll && replacements > 1) return {
		ok: false,
		code: "FS_AMBIGUOUS_EDIT",
		message: `old_string matched ${replacements} times in "${displayPath}"; provide a more specific old_string or set replace_all to true`
	};
	return {
		ok: true,
		content: content.split(oldNorm).join(newNorm),
		replacements
	};
}
//#endregion
//#region src/core/root-write.ts
/** A Windows drive root WITH its trailing separator: `E:\` or `E:/`. */
const DRIVE_ROOT = /^[A-Za-z]:[\\/]$/;
/** A `mkdir '<drive root>'` mention, for errors that arrive without the fields. */
const DRIVE_ROOT_MKDIR = /mkdir\s+['"]?[A-Za-z]:[\\/]['"]?/;
/**
* Whether an error is exactly the drive-root mkdir failure this fallback exists
* for — and nothing else.
*
* The check is deliberately narrow: a broader match would let an unrelated EPERM
* (a real permission denial, a locked file) take the fallback path, which is the
* one outcome this design must never produce.
* @param error - the value thrown by the wrapped `writeText`.
* @returns true only for `EPERM` from a `mkdir` of a drive root.
*/
function isRootMkdirEperm(error) {
	if (error === null || typeof error !== "object") return false;
	const shape = error;
	if (shape.code !== "EPERM") return false;
	if (typeof shape.path === "string") {
		if (!DRIVE_ROOT.test(shape.path)) return false;
		return shape.syscall === void 0 || shape.syscall === "mkdir";
	}
	return typeof shape.message === "string" && DRIVE_ROOT_MKDIR.test(shape.message);
}
/**
* Whether the sandbox policy would have allowed this write.
*
* The fallback only ever runs after the provider already threw the drive-root
* mkdir EPERM, and in the current implementation that means the sandbox's
* containment check PASSED first: `SandboxedFileSystem.writeText` awaits
* `checkedTarget(target, sandboxPolicy)` before delegating to the writer that
* performs the mkdir. So on its own, observing the failure proves permission.
*
* This check keeps that conclusion true even if the order ever changes: it
* re-derives permission from the policy the TOOL stamped on the call, and fails
* CLOSED whenever a confined target cannot be proven to sit inside the workspace
* root. It is not a reimplementation of the sandbox's path identity rules — a
* drive-root target can only be inside a workspace whose root IS that volume, so
* lexical containment answers exactly the question asked here.
* @param mode - the effective sandbox mode, or undefined when nothing confines.
* @param workspaceRoot - the writable root the policy carries, when it has one.
* @param targetPath - the host path the write is aimed at.
* @returns whether taking the fallback stays within what the policy allows.
*/
function rootWriteAllowed(mode, workspaceRoot, targetPath) {
	if (mode === void 0 || mode === "danger-full-access") return true;
	if (mode === "read-only") return false;
	if (typeof workspaceRoot !== "string" || workspaceRoot === "") return false;
	return isWithin(targetPath, workspaceRoot);
}
/**
* Lexical containment for the Windows paths this fallback can see, erring toward
* refusal: separators are unified, the comparison is case-insensitive (Windows
* drive letters and names are), and a trailing separator never changes the answer.
* @param path - candidate host path.
* @param root - the writable root to test against.
* @returns whether `path` is `root` itself or sits beneath it.
*/
function isWithin(path, root) {
	const candidate = normalizeRootPath(path);
	const boundary = normalizeRootPath(root);
	if (candidate === boundary) return true;
	return candidate.startsWith(`${boundary}/`);
}
/** Unify separators, drop a trailing separator, and case-fold for comparison. */
function normalizeRootPath(path) {
	let out = path.replace(/\\/g, "/").replace(/\/{2,}/g, "/");
	if (out.length > 1 && out.endsWith("/")) out = out.replace(/\/+$/, "");
	return out.toLowerCase();
}
/**
* A sibling temp path for the atomic replace: same directory (so `rename` stays
* within one volume and therefore atomic), dot-prefixed, and impossible to
* confuse with the destination.
* @param targetPath - host path of the intended destination.
* @param unique - caller-supplied uniquifier (pid + time + randomness).
* @returns the host path to stage the bytes at before renaming.
*/
function rootWriteTempPath(targetPath, unique) {
	const separator = Math.max(targetPath.lastIndexOf("/"), targetPath.lastIndexOf("\\"));
	return `${separator === -1 ? "" : targetPath.slice(0, separator + 1)}.${separator === -1 ? targetPath : targetPath.slice(separator + 1)}.${unique}.rbk-tmp`;
}
//#endregion
//#region src/root-write-fallback.ts
/**
* Root-directory write fallback for the `write` tool.
*
* On Windows, `write` fails for any file directly under a drive root: the provider
* pre-creates the parent directory, `dirname('E:\\file.txt')` is `'E:\\'` with its
* trailing separator, and Windows answers a `mkdir` on a volume root with EPERM.
* The model then abandons `write` and reaches for the shell — where this plugin
* cannot see the change and therefore cannot roll it back.
*
* `ctx.fs.writeText` is wrapped so the ORIGINAL implementation always runs first
* and, on exactly that failure, the bytes are staged and renamed in place WITHOUT
* the mkdir preflight. Every other outcome is untouched, which is what keeps this
* safe to ship:
*
* - normal writes take the original path and behave identically;
* - any other error propagates unchanged (see `isRootMkdirEperm`);
* - a target the policy would not have permitted is refused (see
*   `rootWriteAllowed`);
* - if the provider ever stops pre-creating the directory, the original succeeds
*   and this code becomes unreachable — it retires itself.
*
* Only the byte landing changes: the write tool still builds its own result from
* the outcome returned here, so the plugin's existing capture (which reads
* `before`/`after` off the tool result) keeps working unchanged. The plugin's own
* rollback restore calls the same wrapped method with a version guard. If the
* provider fails at a drive root, guarded mutations refuse the fallback: native
* rename cannot supply conditional publication and must not weaken that guard.
*
* @module @domitor-syh/dsh-rollback/root-write-fallback
*/
/**
* Prior content read for the outcome's diff basis is capped: a drive-root file is
* unlikely to be enormous, and the provider itself refuses to read an unbounded
* file for a diff (returning `before: null`, which this plugin reports honestly as
* unrestorable rather than restoring a guess).
*/
const BEFORE_LIMIT_BYTES = 8388608;
/**
* Install the fallback on this deployment's fs service.
*
* Both mutations are wrapped, because both reach the same preflight: `write`
* creates a file directly under a drive root and `edit` changes one that is
* already there, and either one sends the model to the shell instead.
*
* Safe to call more than once: the service carries the marker.
* @param ctx - context carrying `fs` (and `sandboxPolicy` under a confined backend).
*/
function installRootWriteFallback(ctx) {
	const fs = ctx.fs;
	if (fs.__rollbackWriteWrapped === true) return;
	if (typeof fs.writeText === "function") {
		const originalWrite = fs.writeText.bind(fs);
		fs.writeText = async (target, content, expected, signal, sandboxPolicy) => {
			try {
				return await originalWrite(target, content, expected, signal, sandboxPolicy);
			} catch (error) {
				if (!isRootMkdirEperm(error)) throw error;
				if (!permitted(ctx, sandboxPolicy, fs, target)) throw error;
				return await writeAtDriveRoot(ctx, fs, target, content, expected, signal, error);
			}
		};
	}
	if (typeof fs.editText === "function") {
		const originalEdit = fs.editText.bind(fs);
		fs.editText = async (target, edit, expected, signal, sandboxPolicy) => {
			try {
				return await originalEdit(target, edit, expected, signal, sandboxPolicy);
			} catch (error) {
				if (!isRootMkdirEperm(error)) throw error;
				if (!permitted(ctx, sandboxPolicy, fs, target)) throw error;
				return await editAtDriveRoot(ctx, fs, target, edit, expected, signal, error);
			}
		};
	}
	fs.__rollbackWriteWrapped = true;
}
/**
* Whether the policy that governed this call allows the fallback to proceed.
*
* The per-call policy is the tool's own; without one (a caller that let the
* provider resolve its default) the deployment default is resolved here, which is
* exactly what the sandbox's own containment check does in that case. A deployment
* with no confining backend at all has no sandbox policy service, and nothing to
* bypass.
* @param ctx - context for the optional `sandboxPolicy` service.
* @param sandboxPolicy - the per-call policy, when the caller supplied one.
* @param fs - the fs service (for the target's host path).
* @param target - the resolved target being written.
* @returns whether the write is within what the policy permits.
*/
function permitted(ctx, sandboxPolicy, fs, target) {
	const hostPath = fs.processPath(target);
	const perCall = sandboxPolicy;
	if (perCall?.mode !== void 0) return rootWriteAllowed(perCall.mode, perCall.workspaceRoot, hostPath);
	const service = ctx.get?.("sandboxPolicy");
	if (service === void 0) return true;
	const resolved = service.resolve?.();
	if (resolved?.mode === void 0) return false;
	return rootWriteAllowed(resolved.mode, resolved.workspaceRoot, hostPath);
}
/**
* Land the bytes without the parent-directory preflight.
*
* Staging in the destination's own directory keeps the replace on one volume and
* therefore atomic. Guarded mutations preserve preflight diagnostics but refuse
* publication: a preflight stat followed by rename cannot enforce a version guard.
* @param ctx - context for logging.
* @param fs - the fs service.
* @param target - the resolved target.
* @param content - the text to write.
* @param expected - the tool's write intent, when it stamped one.
* @param signal - caller cancellation.
* @param cause - the drive-root mkdir failure being compensated for.
* @returns the outcome the caller would have received from the original path.
*/
async function writeAtDriveRoot(ctx, fs, target, content, expected, signal, cause) {
	const hostPath = fs.processPath(target);
	const display = displayPathOf(target, hostPath);
	signal?.throwIfAborted();
	const existing = await fs.stat(target, signal);
	if (existing !== void 0 && existing.type !== void 0 && existing.type !== "file") throw failure("FS_NOT_REGULAR_FILE", `cannot write "${display}": not a regular file`, cause, "write to a regular file instead");
	const intent = expected;
	if (intent?.kind === "replaceIfVersion") {
		if (existing === void 0) throw failure("FS_STALE_VERSION", `cannot write "${display}": file no longer exists`, cause, "re-read the file, then retry");
		if (existing.version !== intent.version) throw failure("FS_STALE_VERSION", `cannot write "${display}": file changed since it was read`, cause, "re-read the file, then retry");
	} else if (intent?.kind === "createIfAbsent" && existing !== void 0) throw failure("FS_NOT_OBSERVED", `cannot overwrite existing "${display}" without reading it first`, cause, "read the file, then retry");
	if (expected !== void 0) throw conditionalPublicationFailure(display, cause);
	const before = await readPriorText(fs, target, content, signal);
	await landBytes(hostPath, content, existing !== void 0, signal);
	const after = await fs.stat(target, signal);
	diagnose(ctx, "info", `[rollback] wrote "${display}" past the drive-root mkdir failure`);
	return {
		operation: existing === void 0 ? "create" : "update",
		version: after?.version ?? `missing:${hostPath}`,
		before,
		after: normalizeLineEndings(content)
	};
}
/**
* Land an edit's bytes the way the provider would have.
*
* The literal match, the line endings and the failure codes are the provider's own
* (see `src/core/literal-edit.ts`); only the publication differs, by staging beside
* the destination instead of pre-creating its parent directory.
* @param ctx - context for logging.
* @param fs - the fs service.
* @param target - the resolved target.
* @param edit - the literal search/replace request.
* @param expected - the version guard, when the tool stamped one.
* @param signal - caller cancellation.
* @param cause - the drive-root mkdir failure being compensated for.
* @returns the outcome the caller would have received from the original path.
*/
async function editAtDriveRoot(ctx, fs, target, edit, expected, signal, cause) {
	const hostPath = fs.processPath(target);
	const display = displayPathOf(target, hostPath);
	signal?.throwIfAborted();
	const existing = await fs.stat(target, signal);
	if (existing === void 0) throw failure("FS_STALE_VERSION", `cannot edit "${display}": file changed since it was read`, cause, "re-read the file, then retry");
	if (existing.type !== void 0 && existing.type !== "file") throw failure("FS_NOT_REGULAR_FILE", `cannot edit "${display}": not a regular file`, cause);
	const guard = expected;
	if (guard?.version !== void 0 && existing.version !== guard.version) throw failure("FS_STALE_VERSION", `cannot edit "${display}": file changed since it was read`, cause, "re-read the file, then retry");
	if (expected !== void 0) throw conditionalPublicationFailure(display, cause);
	const original = await readForEditAt(hostPath, display, signal);
	const request = edit ?? {};
	const applied = applyLiteralEdit(original.content, typeof request.oldString === "string" ? request.oldString : "", typeof request.newString === "string" ? request.newString : "", request.replaceAll === true, display);
	if (!applied.ok) throw failure(applied.code, applied.message, cause);
	await landBytes(hostPath, restoreLineEndings(applied.content, original.lineEndings), true, signal);
	const after = await fs.stat(target, signal);
	diagnose(ctx, "info", `[rollback] edited "${display}" past the drive-root mkdir failure`);
	return {
		version: after?.version ?? `missing:${hostPath}`,
		before: original.content,
		after: applied.content
	};
}
/**
* Stage `content` beside the destination and rename it into place — the same
* atomic replace the provider performs, minus the parent-directory preflight.
*
* On Windows this cannot carry a destination's explicitly modified ACL the way the
* provider's Win32 copy does; an inherited ACL (the ordinary case, since the staged
* file is created in the same directory) is identical either way. The POSIX mode is
* preserved explicitly.
* @param hostPath - destination host path.
* @param content - text to publish.
* @param replacing - whether a file already exists there.
* @param signal - caller cancellation.
*/
async function landBytes(hostPath, content, replacing, signal) {
	const tempPath = rootWriteTempPath(hostPath, `${process.pid}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`);
	let handle;
	try {
		handle = await open(tempPath, "wx");
		await handle.writeFile(content, "utf8");
		if (replacing) {
			const mode = await stat(hostPath).then((info) => info.mode & 4095).catch(() => void 0);
			if (mode !== void 0) await handle.chmod(mode);
		}
		await handle.sync();
		await handle.close();
		handle = void 0;
		signal?.throwIfAborted();
		await rename(tempPath, hostPath);
	} catch (error) {
		try {
			await handle?.close();
		} catch {}
		try {
			await unlink(tempPath);
		} catch {}
		throw error;
	}
}
/**
* Read a file for editing the way the provider does: reject binaries and invalid
* UTF-8, and return normalized content plus the style to restore on write-back.
* @param hostPath - file to read.
* @param display - caller-facing path used in failures.
* @param signal - caller cancellation.
* @returns normalized content and the detected line-ending style.
*/
async function readForEditAt(hostPath, display, signal) {
	const buffer = await readFile(hostPath, signal === void 0 ? {} : { signal });
	signal?.throwIfAborted();
	if (buffer.includes(0)) throw failure("FS_NOT_TEXT", `cannot edit "${display}": binary file`, void 0);
	let raw;
	try {
		raw = new TextDecoder("utf-8", { fatal: true }).decode(buffer);
	} catch {
		throw failure("FS_NOT_TEXT", `cannot edit "${display}": invalid UTF-8 text`, void 0);
	}
	return {
		content: normalizeLineEndings(raw),
		lineEndings: detectLineEndings(raw)
	};
}
/**
* The prior text for the outcome's diff basis, or null when it is not worth (or
* not safe) to carry. Line endings are normalized exactly as the provider does, so
* the fallback's outcome is indistinguishable from the original path's.
* @param fs - the fs service.
* @param target - the resolved target.
* @param content - the text about to be written.
* @param signal - caller cancellation.
* @returns the normalized prior text, or null.
*/
async function readPriorText(fs, target, content, signal) {
	if (Buffer.byteLength(content, "utf8") >= BEFORE_LIMIT_BYTES) return null;
	try {
		const prior = await fs.readText(target, signal);
		return Buffer.byteLength(prior, "utf8") >= BEFORE_LIMIT_BYTES ? null : normalizeLineEndings(prior);
	} catch {
		return null;
	}
}
/** Native rename is atomic but cannot compare the destination's version. */
function conditionalPublicationFailure(display, cause) {
	return failure("EPERM", `cannot mutate "${display}": drive-root fallback does not support conditional publication; guarded mutation refused`, cause);
}
/** The display path the provider would name in a message. */
function displayPathOf(target, fallback) {
	const display = target?.displayPath;
	return typeof display === "string" && display !== "" ? display : fallback;
}
/**
* A guarded-mutation failure in the provider's shape.
*
* The code is preserved because retry and permission layers route on it; the
* recovery instruction is baked into the message because the tool layer only
* appends one to its own `FsError` instances, which this plugin cannot construct
* without taking a runtime dependency on the harness. Only the codes that layer
* treats as remediable carry one, matching its behaviour exactly.
* @param code - the provider's error code.
* @param message - the provider's condition message.
* @param cause - the drive-root mkdir failure being compensated for, when there is one.
* @param remedy - the recovery instruction the tool layer would have appended.
* @returns the error to throw.
*/
function failure(code, message, cause, remedy) {
	const error = new Error(remedy === void 0 ? message : `${message} — ${remedy}`, { cause });
	error.code = code;
	return error;
}
//#endregion
//#region src/core/prune-pricing.ts
/** Price precisely the positional range the next marker will replace.
* Never sort seqs: a surface after earlier replacements need not be numeric order.
* Unknown, duplicated, misaligned or invalid measurements safely decline pricing.
*/
function priceRollbackPrune(marker, nodes) {
	if (marker.range === null || marker.shadowed.length === 0) return null;
	const start = nodes.findIndex((node) => node.seq === marker.range.start);
	if (start < 0) return null;
	const selected = nodes.slice(start, start + marker.shadowed.length);
	if (selected.length !== marker.shadowed.length || selected.at(-1)?.seq !== marker.range.end) return null;
	let total = 0;
	const seen = /* @__PURE__ */ new Set();
	for (let index = 0; index < selected.length; index++) {
		const node = selected[index];
		if (node.seq !== marker.shadowed[index] || seen.has(node.seq) || !Number.isSafeInteger(node.heuristicTokens) || node.heuristicTokens < 0) return null;
		seen.add(node.seq);
		total += node.heuristicTokens;
		if (!Number.isSafeInteger(total)) return null;
	}
	return {
		shadowedRange: {
			start: marker.range.start,
			end: marker.range.end
		},
		shadowedSeqs: [...marker.shadowed],
		shadowedTokenCount: total
	};
}
//#endregion
//#region src/core/model.ts
/** A turn checkpoint with no file changes and no surface events yet. */
function emptyCheckpoint(turn) {
	return {
		turn,
		startSeq: null,
		endSeq: null,
		changes: {}
	};
}
//#endregion
//#region src/core/capture.ts
/**
* Apply a surface position to a checkpoint. Recorded once per turn: the first
* surface event fixes `startSeq`, every surface event advances `endSeq`.
* @param cp - the checkpoint to advance.
* @param surfaceSeq - absolute seq of the surface event, or null if none.
*/
function surfacePos(cp, surfaceSeq) {
	if (surfaceSeq === null) return cp;
	return {
		...cp,
		startSeq: cp.startSeq === null ? surfaceSeq : cp.startSeq,
		endSeq: surfaceSeq
	};
}
/**
* Fold one fs mutation into the checkpoint. The FIRST mutation of a path
* records its `before` (the pre-turn content); later mutations within the
* same turn only advance `after`, so the checkpoint always restores to the
* pre-turn state.
*/
function recordChange(cp, mutation) {
	const existing = cp.changes[mutation.path];
	if (existing === void 0) {
		const kind = mutation.operation === "create" ? "created" : mutation.operation === "remove" ? "removed" : "updated";
		const change = {
			path: mutation.path,
			kind,
			before: mutation.before,
			after: mutation.after,
			...mutation.afterKnown === false ? { afterKnown: false } : {},
			basisKnown: mutation.before !== null || mutation.operation === "create"
		};
		return {
			...cp,
			changes: {
				...cp.changes,
				[mutation.path]: change
			}
		};
	}
	const { afterKnown: _previousAfterKnown, ...previous } = existing;
	const merged = {
		...previous,
		after: mutation.after,
		...mutation.afterKnown === false ? { afterKnown: false } : {}
	};
	return {
		...cp,
		changes: {
			...cp.changes,
			[mutation.path]: merged
		}
	};
}
//#endregion
//#region src/core/sliding-window.ts
/**
* Sliding-window checkpoint store. The tutorial's "仅最近 10 轮" limit is a
* rolling window: older checkpoints are dropped to bound memory.
*
* Pure, dependency-free, and independent of any per-session keying — the host
* plugin owns one instance per live session.
*
* @module @domitor-syh/dsh-rollback/core/sliding-window
*/
var SlidingWindow = class {
	capacity;
	items = [];
	constructor(capacity) {
		this.capacity = capacity;
		if (!Number.isSafeInteger(capacity) || capacity < 1) throw new RangeError("SlidingWindow capacity must be a positive safe integer");
	}
	/** Append one item, evicting the oldest when over capacity. */
	push(item) {
		this.items.push(item);
		if (this.items.length > this.capacity) this.items.shift();
	}
	/** A fresh copy of the retained items, oldest first. */
	snapshot() {
		return [...this.items];
	}
	/** Number of retained items. */
	size() {
		return this.items.length;
	}
	/** Drop everything (HMR / session disposal safety). */
	clear() {
		this.items = [];
	}
};
//#endregion
//#region src/core/session-fold.ts
/**
* Session fold: consume ordered lifecycle descriptors (turn boundaries +
* surface positions + fs mutations) and maintain per-turn checkpoints in a
* sliding window plus the current surface tail.
*
* Pure and dependency-free — the host plugin feeds it translated session
* events, but the folding logic unit-tests in isolation.
*
* @module @domitor-syh/dsh-rollback/core/session-fold
*/
/**
* Extract an {@link FsMutation} from a `write`/`edit` tool's canonical value,
* or return null when the name/value pair is not a tracked mutation.
*
* `write` returns `{ path, operation, before, after }`; `edit` returns
* `{ path, before, after }` (operation is implicitly `update`).
*/
function fsMutationFrom(toolName, value) {
	if (!["write", "edit"].includes(toolName)) return null;
	if (value === null || typeof value !== "object") return null;
	const v = value;
	if (typeof v["path"] !== "string") return null;
	if (typeof v["after"] !== "string") return null;
	const before = v["before"];
	if (before !== null && typeof before !== "string") return null;
	const operation = v["operation"] === "create" ? "create" : "update";
	return {
		path: v["path"],
		operation,
		before,
		after: v["after"]
	};
}
/**
* Maintains the retained per-turn checkpoints for one session.
*
* Checkpoints are pushed on `turn-end` (the tutorial's per-turn checkpoint
* boundary) into a sliding window; the current in-flight turn is a pending
* checkpoint the fold mutates as surface events and fs mutations arrive.
*/
var SessionFold = class {
	capacity;
	checkpoints;
	current = null;
	tail = null;
	constructor(capacity = 10) {
		this.capacity = capacity;
		this.checkpoints = new SlidingWindow(capacity);
	}
	/** Feed one ordered descriptor. */
	fold(event) {
		switch (event.kind) {
			case "turn-start":
				this.closeCurrent();
				this.current = emptyCheckpoint(event.turn);
				break;
			case "turn-end":
				this.closeCurrent();
				break;
			case "surface":
				this.tail = event.seq;
				if (this.current !== null) this.current = surfacePos(this.current, event.seq);
				break;
			case "fs-mutation": if (this.current !== null) this.current = recordChange(this.current, event.mutation);
		}
	}
	closeCurrent() {
		const done = this.current;
		this.current = null;
		if (done === null) return;
		if (done.startSeq === null && Object.keys(done.changes).length === 0) return;
		this.checkpoints.push(done);
	}
	/** The currently-open turn number, or null between turns. */
	inProgressTurn() {
		return this.current === null ? null : this.current.turn;
	}
	/**
	* Record one fs mutation against a SPECIFIC turn, open or already closed.
	*
	* The boundary re-scan reads the filesystem asynchronously, so the turn it anchors
	* to can close while it waits — and folding then would drop the mutation, losing
	* exactly the change the re-scan exists to catch. A turn that already left the
	* retained window cannot take the change; the caller is told so.
	* @param turn - the turn the mutation belongs to.
	* @param mutation - the change to record.
	* @returns whether the mutation found a home.
	*/
	mutationInto(turn, mutation) {
		if (this.current !== null && this.current.turn === turn) {
			this.current = recordChange(this.current, mutation);
			return true;
		}
		const retained = this.checkpoints.snapshot();
		const index = retained.findIndex((checkpoint) => checkpoint.turn === turn);
		if (index === -1) return false;
		const merged = recordChange(retained[index], mutation);
		const rebuilt = [
			...retained.slice(0, index),
			merged,
			...retained.slice(index + 1)
		];
		this.checkpoints.clear();
		for (const checkpoint of rebuilt) this.checkpoints.push(checkpoint);
		return true;
	}
	/** Retained checkpoints, oldest first (ascending turn). */
	snapshots() {
		return this.checkpoints.snapshot();
	}
	/** Current tail seq of the model-visible surface, or null when empty. */
	surfaceTail() {
		return this.tail;
	}
	/**
	* After a successful rollback to before `fromTurn`, drop every retained
	* checkpoint with `turn >= fromTurn` (their file changes have been undone)
	* while keeping earlier checkpoints intact.
	*/
	dropFrom(fromTurn) {
		this.replaceWindow(fromTurn, null);
	}
	/**
	* Drop the undone checkpoints EXCEPT the entries for paths that could not be undone.
	*
	* A rollback that had to skip a file — its pre-turn content was never recorded, or
	* the filesystem refused the write — still truncates the conversation and reports
	* the skip. If the records describing that file were dropped with everything else,
	* the file would leave rollback coverage for good. Keeping just those entries lets a
	* later rollback try again, which is the difference between "a file lock cost you
	* one restore" and "a file lock cost you the file".
	* @param fromTurn - the turn the rollback targeted.
	* @param keepPaths - paths whose changes were NOT undone.
	*/
	dropFromExcept(fromTurn, keepPaths) {
		this.replaceWindow(fromTurn, keepPaths);
	}
	/** Rebuild the retained window, optionally keeping only the named paths' changes. */
	replaceWindow(fromTurn, keepPaths) {
		const kept = [];
		for (const checkpoint of this.checkpoints.snapshot()) {
			if (checkpoint.turn < fromTurn) {
				kept.push(checkpoint);
				continue;
			}
			if (keepPaths === null) continue;
			const changes = {};
			for (const [path, change] of Object.entries(checkpoint.changes)) if (keepPaths.has(path)) changes[path] = change;
			if (Object.keys(changes).length > 0) kept.push({
				...checkpoint,
				changes
			});
		}
		this.checkpoints.clear();
		for (const checkpoint of kept) this.checkpoints.push(checkpoint);
		this.current = null;
	}
	/** Repoint the surface tail (the truncation replace rewrites the tail). */
	setTail(seq) {
		this.tail = seq;
	}
	/** Drop retained state (HMR / session disposal safety). */
	clear() {
		this.current = null;
		this.tail = null;
		this.checkpoints.clear();
	}
};
//#endregion
//#region src/core/restore-plan.ts
/**
* Compute a rollback plan from net conversation-derived state.
*
* For each path, the first mutation supplies the state immediately before the
* rollback target, while the last mutation supplies the conversation-derived
* state at the end of the rolled-back span. Intermediate operations are ignored
* for listing and labels. Equal endpoint states are omitted.
*/
function planRollback(checkpoints, fromTurn, lastSurfaceSeq) {
	const window = checkpoints.filter((cp) => cp.turn >= fromTurn);
	window.sort((a, b) => a.turn - b.turn);
	const net = /* @__PURE__ */ new Map();
	for (const cp of window) for (const change of Object.values(cp.changes)) {
		const existing = net.get(change.path);
		if (existing === void 0) net.set(change.path, {
			first: change,
			after: change.after,
			afterKnown: change.afterKnown !== false
		});
		else {
			existing.after = change.after;
			existing.afterKnown = change.afterKnown !== false;
		}
	}
	const restored = [];
	const skipped = [];
	for (const { first, after, afterKnown } of net.values()) {
		if (!first.basisKnown || first.before === null && first.kind !== "created") {
			skipped.push({
				path: first.path,
				reason: "basis-unknown"
			});
			continue;
		}
		if (afterKnown && first.before === after) continue;
		if (first.before === null) restored.push({
			path: first.path,
			action: "delete",
			content: null,
			kind: "created"
		});
		else if (afterKnown ? after === null : first.kind === "removed") restored.push({
			path: first.path,
			action: "recover",
			content: first.before,
			kind: "removed"
		});
		else restored.push({
			path: first.path,
			action: "restore",
			content: first.before,
			kind: "updated"
		});
	}
	const start = window.length > 0 ? window[0].startSeq : null;
	return {
		fromTurn,
		restored,
		skipped,
		truncation: start !== null && lastSurfaceSeq !== null && lastSurfaceSeq >= start ? {
			start,
			end: lastSurfaceSeq
		} : null
	};
}
//#endregion
//#region src/core/truncation-plan.ts
/**
* The model-facing text of the replacement checkpoint.
*
* Framed like the harness's own compaction checkpoint (`frameSummary`): it says
* what it is and tells the model to continue from the messages that follow
* without acknowledging it, so the model neither has to guess why an
* unexplained user turn appeared nor act on it. Only tracked restorable file
* contents are reverted; unobserved workspace changes and file metadata are not.
* The model must not keep reasoning about edits removed from that tracked set.
*
* Keep the notice short: it remains model-visible until another replacement
* shadows it, and every word is paid on subsequent requests. The test pins both
* the character budget and the tracked-content qualification.
*/
const ROLLBACK_CHECKPOINT_TEXT = "Automated checkpoint: later messages removed; tracked file contents restored. Continue from what remains; don't mention this checkpoint.";
/**
* Provenance stamped on the marker, so the framework and the client both
* recognize this plugin's own node.
*
* The kind must be **producer-owned**. DSH 0.2.0's session format v4 refuses the
* retired `kind: 'plugin'` wrapper outright — `format v4 message requires a
* producer-owned source kind` (`dsh-session-format-v3-to-v4/lib/index.js:126`) —
* and the refusal lands on the marker's own event, which makes every later turn
* in that session fail. Writing the accepted spelling is also exactly what the
* framework's own v3→v4 migration lifts a released wrapper INTO
* (`plugin:<plugin>`, `:87-106`), so a marker written here and a marker carried
* over from an older log end up identical.
*
* The legacy wrapper stays RECOGNIZED on read (see
* {@link isRollbackMarkerSource}): sessions written before this fix hold it, and
* the framework itself rewrites it to this shape when it migrates them.
*/
const ROLLBACK_MARKER_SOURCE = { kind: "plugin:rollback" };
/** The producer-owned source kind format v4 admits. */
const ROLLBACK_MARKER_KIND = `plugin:rollback`;
/**
* Whether a message source is a rollback marker, in either spelling.
*
* Two spellings exist because the framework changed the rule: `<= 0.1.5` stored
* the released `{ kind: 'plugin', plugin: 'rollback' }` wrapper, and v4 requires
* `{ kind: 'plugin:rollback' }`. A session can hold both — an old log migrated
* forward holds the new one, and one written by a pre-fix build holds the old —
* so recognition must accept either, while WRITING only ever emits the new one.
* @param source - the message source to identify.
* @returns true when this plugin produced the message.
*/
function isRollbackMarkerSource(source) {
	if (source === null || typeof source !== "object") return false;
	const candidate = source;
	if (candidate.kind === ROLLBACK_MARKER_KIND) return true;
	return candidate.kind === "plugin" && candidate.plugin === "rollback";
}
/**
* Both accepted spellings of one positional `replace`, newest framework first.
*
* DSH 0.1.5 renamed the range's two ends — `{ start, end }` (<=0.1.1) became
* `{ startSeq, endSeq }` — and `isReplaceOp` requires EXACTLY the three keys
* `op`/`startSeq`/`endSeq` (`dsh-session/lib/index.js:262-264`), so the older
* spelling is now rejected outright with `carries an invalid replace surfaceOp`
* (`:279`). The modern spelling is therefore offered first: on 0.1.5 — the build
* this plugin must work on — the first attempt is the one that lands, and no
* error is raised at all. The legacy spelling stays as the fallback for an older
* host, which is why the plugin does not simply rename the fields.
* @param range - the inclusive surface range the marker replaces.
* @returns the modern spelling, then the legacy one.
*/
function replaceSurfaceOpCandidates(range) {
	return [{
		op: "replace",
		startSeq: range.start,
		endSeq: range.end
	}, {
		op: "replace",
		start: range.start,
		end: range.end
	}];
}
/**
* Whether a failed append is the framework rejecting the SHAPE of a replace
* surface op, rather than a real defect in the replacement itself.
*
* This is the gate on the one retry {@link withReplaceSurfaceOpFallback} makes,
* so it must match a shape complaint about the op and nothing else. Every
* message the installed build raises about the op's shape names the field
* (`… carries an invalid replace surfaceOp`, `… carries an invalid surfaceOp`),
* while the failures that must NOT trigger a retry never pair "invalid" with
* "surfaceOp" — `surface replace: start seq 5 not found in surface`,
* `sourceEventSeqs must include every shadowed surface node; missing 5`, and
* `… is surface-eligible and requires a surfaceOp marker` all fail this test.
* Matching on those two words rather than on one build's exact sentence keeps
* the fallback working on a host whose wording drifted.
* @param error - the value an append threw.
* @returns true when the op's field spelling is what was refused.
*/
function isReplaceOpShapeRejection(error) {
	const message = error instanceof Error ? error.message : String(error);
	return /invalid[\s\S]*surfaceOp/i.test(message);
}
/**
* Run one marker append, writing the surface-op spelling the installed build accepts.
*
* The preferred (0.1.5) spelling is attempted first and, ONLY when the framework
* rejects that op's shape, the legacy spelling is attempted once. The retry is
* safe because a rejected append persists nothing: `Session.append` validates
* synchronously through `SurfaceManager.validateNext` BEFORE `this.log.push(event)`
* (`dsh-session/lib/index.js:1190` then `:1200`), and the `session/event`
* observers persistence buffers from fire only after that push (`:1202`, e.g.
* `dsh-session-persistence-jsonl/lib/index.js:407`). A failed attempt therefore
* leaves the log — and the durable file — untouched, so exactly one of the two
* attempts can ever commit. The retry is also deliberately NOT offered on any
* other failure: a genuine problem (a shadowed node missing from the surface, an
* incomplete `sourceEventSeqs`) fails the same way in both spellings, and
* retrying would only replace a precise diagnostic with a second, vaguer one.
*
* The field-name union is narrowed with a single cast at the framework boundary
* in `service.ts`; this function stays pure, so the strategy itself is testable.
* @param range - the inclusive surface range the marker replaces.
* @param attempt - performs the append with one candidate spelling.
* @returns whatever `attempt` returned for the spelling that landed.
* @throws the first attempt's error when it was not a shape rejection, otherwise
*   the second attempt's error — the real one, since the shape is then accepted.
*/
function withReplaceSurfaceOpFallback(range, attempt) {
	const [preferred, legacy] = replaceSurfaceOpCandidates(range);
	try {
		return attempt(preferred);
	} catch (error) {
		if (!isReplaceOpShapeRejection(error)) throw error;
		return attempt(legacy);
	}
}
/**
* The seq of the `turn/start` that opens `turn`, or null when the log has none.
*
* The LAST match wins: a session damaged by an older plugin build can hold a
* synthetic marker turn and the real turn under the same number, and the real
* turn is the later of the two.
*/
function turnStartSeqFor(view, turn) {
	let found = null;
	for (const event of view.events) {
		if (event.type !== "turn/start") continue;
		if (event.data?.turn === turn) found = event.seq;
	}
	return found;
}
/** The type of the event stored at one seq, or null when the view's log lacks it. */
function eventTypeAtSeq(view, seq) {
	for (const event of view.events) if (event.seq === seq) return event.type;
	return null;
}
/**
* Whether one seq sits inside `turn`'s own span: at or after its `turn/start`, and
* before the next turn's.
*
* This is the test that separates "a node of the turn being rolled back" from "a node
* that merely comes later in the surface", and the difference is not cosmetic — it is
* the whole of the 2026-10-03 defect. See {@link alreadyShadowed}.
*/
function seqInsideTurn(view, turn, seq) {
	const start = turnStartSeqFor(view, turn);
	if (start === null) return false;
	if (seq < start) return false;
	let closing = null;
	for (const event of view.events) {
		if (event.type !== "turn/end") continue;
		if (event.data?.turn !== turn) continue;
		closing = event.seq;
	}
	if (closing !== null) return seq <= closing;
	for (const event of view.events) {
		if (event.type !== "turn/start") continue;
		if (event.seq > start && event.seq <= seq) return false;
	}
	return true;
}
/**
* Whether the target turn's model-visible output is ALREADY shadowed — that is, the
* turn was rolled back before.
*
* Measured on the desktop (2026-10-03), this is what four rollbacks of one turn did:
* the first shadowed the turn correctly; the three after it each found the turn gone
* from the SURFACE but still present in the LOG, so the range search below started at
* the first surface node at or after the turn's boundary — which was the PREVIOUS
* MARKER. The framework replaces what a range covers, so each of those rollbacks
* destroyed the marker before it, and with it the window that was hiding the turn:
* rolling back again REVEALED what the last rollback had hidden, wrote a marker whose
* range was a single seq (`[60,60]`, `[75,75]`, `[93,93]` in the log), and reported
* "已回退…已截断对话" while changing nothing the user could see.
*
* The turn's own boundary is read from the log, which still holds it, so presence in
* the log is not evidence of presence in the surface: what decides is whether the
* surface node the range would START at belongs to this turn. When it does not, there
* is nothing of this turn left to shadow.
* @param view - the session view.
* @param fromTurn - the turn the rollback targeted.
* @returns whether the turn's output is already gone from the model-visible surface.
*/
function alreadyShadowed(view, fromTurn) {
	const boundary = turnStartSeqFor(view, fromTurn);
	if (boundary === null) return false;
	const head = view.surface.nodes.find((seq) => seq >= boundary);
	if (head === void 0) return false;
	return !seqInsideTurn(view, fromTurn, head);
}
/**
* The user-facing refusal for a rollback whose target turn is already shadowed, or null
* when the rollback may proceed.
*
* Colocated with {@link alreadyShadowed} rather than with the other refusals because it
* is the only one that has to read the session view; the wording stays in the style of
* `rollback-guard.ts`: what is wrong, and what the user can do instead. Nothing is
* offered as a remedy here on purpose — "roll back an earlier turn" is what the picker
* already offers, and an already-shadowed turn is simply not a target.
* @param view - the session view.
* @param fromTurn - the turn the rollback targeted.
* @returns the refusal text, or null when the rollback may proceed.
*/
function rolledBackAlready(view, fromTurn) {
	if (!alreadyShadowed(view, fromTurn)) return null;
	return `第 ${fromTurn} 轮已经在回退点之前（该轮已被回退过），再回退一次不会改变任何东西，因此没有执行。`;
}
/**
* The surface seq of the system-prompt node a rollback must never shadow, or null
* when node 0 holds something else.
*
* 0.1.5's rule is positional: it protects surface NODE 0 and only when the event
* recorded there is a `system/message` (`dsh-session/lib/index.js:379-381` — the
* same check the browser replays through `dsh-client-connection/lib/client.js:1952-1955`).
* Later `system/message` nodes carry no protection at all ("later system nodes
* carry no protection and a compaction range may shadow them"), so this answers
* for index 0 and nothing else, and it answers by type — not by a hard-coded seq
* — because the harness appends the system prompt from inside the first turn's own
* step (`dsh-agent-loop/lib/index.js:1023`), each build and each resumed session
* giving it whatever seq that step reached.
*
* A node whose event cannot be read is NOT reported as the system prompt: the
* framework makes the same lookup against the same log and also declines to
* protect it, so the two agree on what may be replaced.
* @param view - the session view, whose surface and log are addressed by seq.
* @returns the protected node's seq, or null when there is none.
*/
function systemPromptNodeSeq(view) {
	const head = view.surface.nodes[0];
	if (head === void 0) return null;
	return eventTypeAtSeq(view, head) === "system/message" ? head : null;
}
/**
* Surface nodes at or after `fromTurn`'s opening boundary, BEFORE the
* system-prompt protection is applied — the range an unprotected build would take.
*/
function boundarySurfaceFrom(view, fromTurn) {
	const boundary = turnStartSeqFor(view, fromTurn);
	if (boundary === null) return [];
	const nodes = view.surface.nodes;
	const startIdx = nodes.findIndex((seq) => seq >= boundary);
	if (startIdx === -1) return [];
	if (!seqInsideTurn(view, fromTurn, nodes[startIdx])) return [];
	return [...nodes.slice(startIdx)];
}
/**
* Drop the protected system-prompt node from a range that would start on it.
*
* The clamp is one node deep and CONDITIONAL, both by the framework's own rule: a
* range that starts later than node 0 is untouched, and a node 0 that is not the
* system prompt (a build that keeps the prompt out of history ships a session
* whose first surface node is the user's own message) is replaceable as before.
* Clamping unconditionally would be a real defect — it would leave that first
* rolled-back user message in the model's context.
* @param view - the session view.
* @param shadowed - the pre-clamp range, in surface order.
* @returns the range a marker may actually replace; empty when the clamp consumed it.
*/
function withoutSystemPromptHead(view, shadowed) {
	const head = view.surface.nodes[0];
	if (shadowed.length === 0 || head === void 0 || shadowed[0] !== head) return [...shadowed];
	if (systemPromptNodeSeq(view) !== head) return [...shadowed];
	return shadowed.slice(1);
}
/**
* Surface nodes a rollback to before `fromTurn` may replace: the nodes at or after
* that turn's opening boundary, minus the system-prompt node. Empty when the turn
* never opened, when the surface holds nothing from it, or when the ONLY node the
* clamp left in range was the system prompt itself.
*
* The marker is appended in the same breath as this computation, so the live
* surface IS the range: nothing can have been appended in between, which is why
* no captured-range bookkeeping is needed.
*/
function shadowedSurfaceFrom(view, fromTurn) {
	return withoutSystemPromptHead(view, boundarySurfaceFrom(view, fromTurn));
}
/**
* The shadowed seqs, ordered so the session store keeps them VERBATIM.
*
* The JSONL store has a lossless range encoding for this one field: a STRICTLY
* INCREASING list containing a run of three or more consecutive seqs is written as a
* single `[start, end]` pair (`encodeSeqRanges`, `dsh-session/lib/index.js:982`). On
* 2026-10-03 a marker written that way left a session that could never be opened again:
* the runtime consumer of the field demands every entry be a non-negative safe integer
* (`:320`), so the pair — a valid STORAGE form — was not a valid RUNTIME value. The
* transcript stood at "载入历史…" from then on, and every later rollback in that session
* had nothing left to hide. Replaying the session's real 108-event log through the
* framework's own append path, this marker was the ONLY event it refused.
*
* The runtime has no ordering requirement of its own: entries must be unique and must
* name earlier events (`:321-325`), nothing more. So leading with the LAST seq keeps the
* list exactly as legal, keeps every element, and leaves `isStrictlyIncreasing` false —
* which is the encoder's entire precondition (`:983`). Nothing about the range changes;
* only its spelling, and only so the spelling survives the store intact.
*
* Fewer than three seqs cannot contain a run of three, so short lists are left in their
* natural order.
* @param shadowed - the surface seqs the marker replaces, ascending.
* @returns the same seqs, spelled so the store will not compress them.
*/
function seqsForStorage(shadowed) {
	if (shadowed.length < 3) return [...shadowed];
	return [shadowed[shadowed.length - 1], ...shadowed.slice(0, -1)];
}
/**
* Build the replacement checkpoint for one rollback, or null when the surface
* holds nothing to shadow (an earlier marker already covers the range).
*
* Two outcomes carry a marker. Normally the range is the clamped surface tail from
* the targeted turn, and the marker replaces it. When the clamp leaves NOTHING to
* replace — the only node in range was the system prompt — the marker still
* carries the checkpoint text but no replacement ({@link TruncationMarkerPlan.range}
* is null), because a `replace` over that node is exactly what the framework
* refuses and a `replace` over nothing cannot be spelled. The distinction is drawn
* from the PRE-clamp range: a rollback that found no surface output at all writes
* nothing, exactly as before.
*/
function planTruncationMarker(view, input) {
	const boundary = boundarySurfaceFrom(view, input.fromTurn);
	if (boundary.length === 0) return null;
	const shadowed = withoutSystemPromptHead(view, boundary);
	const data = {
		id: input.messageId,
		role: "user",
		source: ROLLBACK_MARKER_SOURCE,
		content: [{
			type: "text",
			text: ROLLBACK_CHECKPOINT_TEXT
		}]
	};
	if (shadowed.length === 0) return {
		shadowed,
		data,
		range: null,
		sourceEventSeqs: []
	};
	return {
		shadowed,
		data,
		range: {
			start: shadowed[0],
			end: shadowed[shadowed.length - 1]
		},
		sourceEventSeqs: seqsForStorage(shadowed)
	};
}
//#endregion
//#region src/core/log-replay.ts
/**
* Pure replay helpers for rollback markers and dead turns.
* @module @domitor-syh/dsh-rollback/core/log-replay
*/
function replacedRangeOf(op) {
	if (op === null || typeof op !== "object") return null;
	const candidate = op;
	if (candidate.op !== "replace") return null;
	const [start, end] = "startSeq" in candidate ? [candidate.startSeq, candidate.endSeq] : [candidate.start, candidate.end];
	if (typeof start !== "number" || typeof end !== "number" || end < start) return null;
	if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || end < 0) return null;
	return {
		start,
		end
	};
}
function replacedSurfaceRanges(events) {
	const ranges = [];
	for (const event of events) {
		if (event.type !== "user/message") continue;
		const source = event.data?.source;
		if (!isRollbackMarkerSource(source)) continue;
		const range = replacedRangeOf(event.surfaceOp);
		if (range !== null) ranges.push(range);
	}
	return ranges;
}
function isReplacedSeq(seq, ranges) {
	return ranges.some((range) => seq >= range.start && seq <= range.end);
}
const SURFACE_TYPES = /* @__PURE__ */ new Set([
	"system/message",
	"user/message",
	"assistant/message",
	"tool/result"
]);
function isAppendSurface(event) {
	return SURFACE_TYPES.has(event.type) && !isReplaceSurfaceOp(event.surfaceOp);
}
function isReplaceSurfaceOp(op) {
	return op === "replace" || op !== null && typeof op === "object" && op.op === "replace";
}
function turnSpans(events) {
	const ordered = [...events].sort((a, b) => a.seq - b.seq);
	const spans = [];
	for (const event of ordered) {
		if (event.type !== "turn/start") continue;
		const turn = event.data?.turn;
		if (typeof turn !== "number" || !Number.isSafeInteger(turn)) continue;
		spans.push({
			turn,
			start: event.seq,
			end: null,
			surfaceSeqs: [],
			sawSurface: false
		});
	}
	for (const span of spans) {
		const closing = ordered.find((event) => event.type === "turn/end" && event.data?.turn === span.turn && event.seq >= span.start);
		const next = spans.find((other) => other.start > span.start);
		span.end = closing?.seq ?? (next === void 0 ? null : next.start - 1);
	}
	for (const event of ordered) {
		if (!isAppendSurface(event)) continue;
		let owner;
		for (const span of spans) if (span.start <= event.seq && (owner === void 0 || span.start > owner.start)) owner = span;
		if (owner === void 0 || owner.end !== null && event.seq > owner.end) continue;
		owner.sawSurface = true;
		if (event.type !== "system/message") owner.surfaceSeqs.push(event.seq);
	}
	return spans;
}
/** Turns whose actual model-visible surface span intersects a replaced range. */
function deadTurnsOf(events) {
	const ranges = replacedSurfaceRanges(events);
	const dead = /* @__PURE__ */ new Set();
	if (ranges.length === 0) return dead;
	for (const span of turnSpans(events)) if (span.surfaceSeqs.length > 0) {
		if (span.surfaceSeqs.some((seq) => isReplacedSeq(seq, ranges))) dead.add(span.turn);
	} else if (!span.sawSurface && isReplacedSeq(span.start, ranges)) dead.add(span.turn);
	return dead;
}
//#endregion
//#region src/core/rollback-guard.ts
/**
* The one rule about WHEN a rollback may run.
*
* No rollback while a turn is open, whatever the target turn. The agent loop holds a
* position in the model-visible surface and keeps appending to it, so truncating
* underneath a running turn would shadow history that turn is still writing while its
* later output stays; restoring files underneath it would fight whatever it is doing.
* A command does not interrupt the run either, so this refusal — not the command's
* own timing — is what keeps a run and a rollback from interleaving.
*
* Pure and DSH-free, so the wording and the rule can be pinned by a test.
*
* @module @domitor-syh/dsh-rollback/core/rollback-guard
*/
/**
* Why this rollback must not run, or null when it may.
* @param inProgressTurn - the currently open turn, or null between turns.
* @returns the user-facing refusal, or null.
*/
function rollbackRefusal(inProgressTurn) {
	if (inProgressTurn === null) return null;
	return `第 ${inProgressTurn} 轮还在进行中，不能回退：请先暂停（或等这一轮输出结束）再回退。`;
}
/**
* Why this TARGET is out of reach, or null when it can be honored.
*
* Retained checkpoints are a sliding window, so a target older than the oldest one
* cannot be reconstructed: the records that would describe that state were dropped
* long ago. Planning anyway does not fail — it silently restores from the OLDEST
* retained records instead, which is a different state than the one the user asked
* for, and says nothing about it. Refusing is the only honest answer.
*
* A target INSIDE the window is fine even when that particular turn kept no
* checkpoint (a turn with no output and no file changes is not retained): the
* records from the turns after it are exactly the ones that describe it.
* @param fromTurn - the turn the rollback targets.
* @param availableTurns - turns with retained checkpoints.
* @returns the user-facing refusal, or null.
*/
function windowRefusal(fromTurn, availableTurns) {
	if (availableTurns.length === 0) return "当前会话没有可回退的轮次。";
	const oldest = Math.min(...availableTurns);
	const newest = Math.max(...availableTurns);
	if (!Number.isSafeInteger(fromTurn) || fromTurn < 1) return "回退轮次必须为正整数。";
	if (fromTurn >= oldest && fromTurn <= newest) return null;
	if (fromTurn > newest) return `目标轮次尚不可回退：最近可回退范围为第 ${oldest}–${newest} 轮。`;
	return `超出可回退范围：只能回退到最近保留的检查点（第 ${oldest}–${newest} 轮，共 ${availableTurns.length} 轮），更早的已丢弃。`;
}
//#endregion
//#region src/core/boundary-scan.ts
/** Findings belong to the boundary scanned, never a stale earlier confirmation. */
function findingTurn(lastSeenTurn, scannedTurn) {
	return scannedTurn;
}
/**
* Accept a typed probe; plain observed/null is retained for existing callers where
* null has the strict meaning confirmed ENOENT (not any caught filesystem error).
*/
function planBoundaryAction(tracked, probe) {
	let observed;
	if (probe !== null && "kind" in probe) {
		if (probe.kind === "unknown") return {
			kind: "unknown",
			reason: probe.reason
		};
		observed = probe.kind === "missing" ? null : probe.value;
	} else observed = probe;
	if (observed === null) {
		if (tracked.missing) return { kind: "none" };
		if (tracked.lastKnown === null) return { kind: "unrestorable" };
		return {
			kind: "missing",
			before: tracked.lastKnown
		};
	}
	if (tracked.missing) return {
		kind: "created",
		observed
	};
	if (tracked.lastKnown === null) return {
		kind: "adopt",
		observed
	};
	if (observed.content === tracked.lastKnown) return { kind: "none" };
	return {
		kind: "changed",
		before: tracked.lastKnown,
		after: observed.content,
		observed
	};
}
//#endregion
//#region src/boundary-rescan.ts
/**
* Host-side watched-file registry and filesystem probes. Scans are serialized per
* session. Probe failures preserve the previous baseline; persistence failures reject
* scan/settled so rollback cannot silently proceed with incomplete checkpoints.
*/
const MAX_WATCHED_BYTES = 8388608;
const MAX_PATHS = 512;
const MAX_PATH_BYTES$2 = 16384;
const MAX_AGGREGATE_BYTES = 67108864;
const MAX_PENDING_SCANS = 4;
var BoundaryRescan = class {
	deps;
	watched = /* @__PURE__ */ new Map();
	inFlight = /* @__PURE__ */ new Map();
	failures = /* @__PURE__ */ new Map();
	pending = /* @__PURE__ */ new Map();
	pendingCounts = /* @__PURE__ */ new Map();
	warned = /* @__PURE__ */ new Set();
	dispatches = /* @__PURE__ */ new WeakMap();
	constructor(deps) {
		this.deps = deps;
	}
	/** null is unknown tool output, not an empty or confirmed absent file. */
	observe(sessionId, path, content, turn = null) {
		const registry = this.registryFor(sessionId);
		if (Buffer.byteLength(path, "utf8") > MAX_PATH_BYTES$2 || !registry.has(path) && registry.size >= MAX_PATHS) {
			this.failures.set(sessionId, {
				kind: "scan",
				error: /* @__PURE__ */ new Error("边界观察路径数量或路径长度超过上限，回退依据已锁定。")
			});
			return;
		}
		if (content !== null && Buffer.byteLength(content, "utf8") > MAX_WATCHED_BYTES) {
			this.failures.set(sessionId, {
				kind: "scan",
				error: /* @__PURE__ */ new Error(`边界观察文件超过恢复上限：${path}`)
			});
			return;
		}
		const aggregate = [...registry.values()].reduce((sum, item) => sum + (item.lastKnown === null ? 0 : Buffer.byteLength(item.lastKnown, "utf8")), 0);
		if (!registry.has(path) && content !== null && aggregate + Buffer.byteLength(content, "utf8") > MAX_AGGREGATE_BYTES) {
			this.failures.set(sessionId, {
				kind: "scan",
				error: /* @__PURE__ */ new Error("边界观察累计内容超过上限，回退依据已锁定。")
			});
			return;
		}
		registry.set(path, {
			lastKnown: content,
			size: null,
			mtimeMs: null,
			missing: false,
			lastSeenTurn: turn
		});
	}
	/** Clear a transient scan failure after all supplied rollback outcomes are durable. */
	clearTransientFailure(sessionId) {
		if (this.failures.get(sessionId)?.kind === "scan") this.failures.delete(sessionId);
	}
	/**
	* Install the exact state after successful rollback I/O. Persistence runs before the
	* in-memory registry is changed; a persistence error remains latched and cannot be
	* cleared by recovery.
	* only successful paths belong here. Untouched/failed paths retain their baselines.
	* saveBaseline must be wired to durable storage for restart coverage.
	*/
	resetAfterRollback(sessionId, outcomes) {
		try {
			this.deps.saveBaseline?.(sessionId, outcomes);
		} catch (error) {
			this.failures.set(sessionId, {
				kind: "persistence",
				error
			});
			throw error;
		}
		const registry = this.registryFor(sessionId);
		for (const outcome of outcomes) registry.set(outcome.path, {
			lastKnown: outcome.content,
			size: null,
			mtimeMs: null,
			missing: outcome.content === null,
			lastSeenTurn: null
		});
		this.clearTransientFailure(sessionId);
	}
	/** Independent pre-dispatch observations: never mutate shared or durable state.
	* Separate snapshots prevent overlapping tools from replacing each other's basis.
	*/
	async captureDispatch(sessionId) {
		const registry = this.registryFor(sessionId);
		const original = new Map(registry);
		const snapshot = new Map(original);
		try {
			await this.runOnce(sessionId, null, snapshot);
		} catch (error) {
			if (this.failures.get(sessionId)?.kind !== "persistence") this.failures.set(sessionId, {
				kind: "scan",
				error
			});
			throw error;
		}
		this.dispatches.set(snapshot, {
			sessionId,
			original,
			registry
		});
		return snapshot;
	}
	async finishDispatch(sessionId, turn, snapshot) {
		try {
			const dispatch = this.dispatches.get(snapshot);
			if (dispatch?.sessionId !== sessionId) throw new Error("工具派发观察不属于此会话或已完成。");
			this.dispatches.delete(snapshot);
			for (const path of snapshot.keys()) if (this.registryFor(sessionId) !== dispatch.registry || dispatch.registry.get(path) !== dispatch.original.get(path)) snapshot.delete(path);
			await this.runOnce(sessionId, turn, snapshot, (path) => this.registryFor(sessionId) === dispatch.registry && dispatch.registry.get(path) === dispatch.original.get(path));
		} catch (error) {
			if (this.failures.get(sessionId)?.kind !== "persistence") this.failures.set(sessionId, {
				kind: "scan",
				error
			});
			throw error;
		}
	}
	/** Queue scans serially; retain only the newest pending boundary anchor. */
	scan(sessionId, turn) {
		const previous = this.inFlight.get(sessionId);
		if (previous !== void 0) {
			const count = this.pendingCounts.get(sessionId) ?? 0;
			if (count >= MAX_PENDING_SCANS) {
				const error = /* @__PURE__ */ new Error("边界扫描队列超过上限，回退依据已锁定。");
				this.failures.set(sessionId, {
					kind: "scan",
					error
				});
				return Promise.reject(error);
			}
			this.pendingCounts.set(sessionId, count + 1);
			this.pending.set(sessionId, turn);
			return previous;
		}
		const task = this.runOnce(sessionId, turn).then(async () => {
			const next = this.pending.get(sessionId);
			this.pending.delete(sessionId);
			this.pendingCounts.delete(sessionId);
			if (next !== void 0) {
				if (this.inFlight.get(sessionId) === task) this.inFlight.delete(sessionId);
				await this.scan(sessionId, next);
			}
		});
		this.inFlight.set(sessionId, task);
		task.then(() => {
			if (this.inFlight.get(sessionId) === task) this.inFlight.delete(sessionId);
		}, (error) => {
			if (this.failures.get(sessionId)?.kind !== "persistence") this.failures.set(sessionId, {
				kind: "scan",
				error
			});
			if (this.inFlight.get(sessionId) === task) this.inFlight.delete(sessionId);
		});
		return task;
	}
	/** Drain all work queued while waiting, then reject any latched recording failure. */
	async settled(sessionId) {
		let task;
		while ((task = this.inFlight.get(sessionId)) !== void 0) await task;
		const failure = this.failures.get(sessionId);
		if (failure !== void 0) throw failure.error;
	}
	async runOnce(sessionId, turn, registry = this.registryFor(sessionId), current = () => true) {
		let failure;
		for (const [path, state] of [...registry]) try {
			await this.checkOne(sessionId, turn, path, state, registry, current);
			if ([...registry.values()].reduce((sum, item) => sum + (item.lastKnown === null ? 0 : Buffer.byteLength(item.lastKnown, "utf8")), 0) > MAX_AGGREGATE_BYTES) throw new Error("工具派发观察累计内容超过上限；回退依据已锁定。");
		} catch (error) {
			failure = error;
			this.warnOnce(`scan:${sessionId}:${path}`, `[dsh-rollback] boundary re-check failed for ${path}: ${errorMessage$2(error)}`);
			break;
		}
		if (failure !== void 0) throw failure;
	}
	/** Load sidecar paths plus independent rollback baselines. */
	prime(sessionId) {
		try {
			const known = this.deps.knownContent(sessionId);
			const primed = /* @__PURE__ */ new Map();
			for (const path of /* @__PURE__ */ new Set([...this.deps.watchedPaths(sessionId), ...known.keys()])) {
				const entry = known.get(path);
				primed.set(path, {
					lastKnown: entry?.content ?? null,
					size: null,
					mtimeMs: null,
					missing: entry?.missing === true,
					lastSeenTurn: entry?.turn ?? null
				});
			}
			if (primed.size > MAX_PATHS) throw new Error(`边界观察路径数量超过上限 ${MAX_PATHS}；回退依据已锁定。`);
			let aggregate = 0;
			for (const [path, state] of primed) {
				if (Buffer.byteLength(path, "utf8") > MAX_PATH_BYTES$2) throw new Error(`边界观察路径过长：${path}`);
				if (state.lastKnown !== null) {
					const bytes = Buffer.byteLength(state.lastKnown, "utf8");
					if (bytes > MAX_WATCHED_BYTES || (aggregate += bytes) > MAX_AGGREGATE_BYTES) throw new Error("边界观察累计内容超过上限；回退依据已锁定。");
				}
			}
			this.watched.set(sessionId, primed);
		} catch (error) {
			this.failures.set(sessionId, {
				kind: "scan",
				error
			});
			throw error;
		}
	}
	/** @deprecated Use resetAfterRollback with exact successful outcomes instead. */
	forget(sessionId) {
		const registry = this.watched.get(sessionId);
		if (registry === void 0) return;
		for (const [path, previous] of registry) registry.set(path, {
			lastKnown: null,
			size: null,
			mtimeMs: null,
			missing: false,
			lastSeenTurn: previous.lastSeenTurn ?? null
		});
	}
	registryFor(sessionId) {
		const existing = this.watched.get(sessionId);
		if (existing !== void 0) return existing;
		const created = /* @__PURE__ */ new Map();
		this.watched.set(sessionId, created);
		return created;
	}
	async checkOne(sessionId, turn, path, state, registry, current) {
		const hostPath = await this.deps.hostPathOf(sessionId, path);
		if (registry.get(path) !== state || !current(path)) return;
		if (hostPath === void 0) throw new Error(`Cannot resolve watched path ${path}; rollback coverage is unknown`);
		const fingerprint = await statFingerprint(hostPath);
		if (registry.get(path) !== state || !current(path)) return;
		if (fingerprint.kind === "unknown") throw new Error(`Could not observe ${path}; preserving rollback baseline (${fingerprint.reason})`);
		if (fingerprint.kind === "observed" && fingerprint.value.size > MAX_WATCHED_BYTES) throw new Error(`Could not read ${path}: ${fingerprint.value.size} bytes exceeds the ${MAX_WATCHED_BYTES}-byte limit; preserving rollback baseline`);
		const probe = fingerprint.kind === "missing" ? fingerprint : await readObserved(hostPath);
		if (registry.get(path) !== state || !current(path)) return;
		if (probe.kind === "unknown") throw new Error(`Could not read ${path}; preserving rollback baseline (${probe.reason})`);
		if (probe.kind === "observed" && fingerprint.kind === "observed" && (probe.value.size !== fingerprint.value.size || probe.value.mtimeMs !== fingerprint.value.mtimeMs)) throw new Error(`File changed while reading ${path}; rollback coverage is unknown`);
		const observed = probe.kind === "missing" ? null : probe.value;
		if (turn === null) {
			registry.set(path, observed === null ? {
				...state,
				lastKnown: null,
				size: null,
				mtimeMs: null,
				missing: true
			} : {
				...state,
				lastKnown: observed.content,
				size: observed.size,
				mtimeMs: observed.mtimeMs,
				missing: false
			});
			return;
		}
		const action = planBoundaryAction(state, observed);
		switch (action.kind) {
			case "none":
				if (observed !== null) registry.set(path, {
					...state,
					size: observed.size,
					mtimeMs: observed.mtimeMs,
					missing: false,
					lastSeenTurn: turn
				});
				return;
			case "adopt":
				registry.set(path, {
					lastKnown: action.observed.content,
					size: action.observed.size,
					mtimeMs: action.observed.mtimeMs,
					missing: false,
					lastSeenTurn: turn
				});
				return;
			case "created":
				this.record(sessionId, findingTurn(state.lastSeenTurn, turn), {
					path,
					operation: "create",
					before: null,
					after: action.observed.content
				});
				registry.set(path, {
					lastKnown: action.observed.content,
					size: action.observed.size,
					mtimeMs: action.observed.mtimeMs,
					missing: false,
					lastSeenTurn: turn
				});
				return;
			case "changed":
				this.record(sessionId, findingTurn(state.lastSeenTurn, turn), {
					path,
					operation: "update",
					before: action.before,
					after: action.after
				});
				registry.set(path, {
					lastKnown: action.after,
					size: action.observed.size,
					mtimeMs: action.observed.mtimeMs,
					missing: false,
					lastSeenTurn: turn
				});
				return;
			case "missing":
				this.record(sessionId, findingTurn(state.lastSeenTurn, turn), {
					path,
					operation: "remove",
					before: action.before,
					after: null
				});
				registry.set(path, {
					...state,
					lastKnown: action.before,
					size: null,
					mtimeMs: null,
					missing: true
				});
				return;
			case "unrestorable": throw new Error(`${path} disappeared before the plugin read it; rollback cannot restore it`);
			case "unknown": throw new Error(action.reason);
		}
	}
	record(sessionId, turn, mutation) {
		try {
			this.deps.record(sessionId, turn, mutation);
		} catch (error) {
			this.failures.set(sessionId, {
				kind: "persistence",
				error
			});
			throw error;
		}
	}
	warnOnce(key, message) {
		if (this.warned.has(key)) return;
		this.warned.add(key);
		this.deps.warn(message);
	}
};
/** Only ENOENT confirms absence; directories and every other errno remain unknown. */
async function statFingerprint(hostPath) {
	try {
		const info = await lstat(hostPath);
		if (!info.isFile()) return {
			kind: "unknown",
			reason: "path is not a regular file"
		};
		return {
			kind: "observed",
			value: {
				size: info.size,
				mtimeMs: info.mtimeMs
			}
		};
	} catch (error) {
		return failedProbe(error);
	}
}
async function readObserved(hostPath) {
	try {
		const before = await lstat(hostPath);
		if (!before.isFile()) return {
			kind: "unknown",
			reason: "path is not a regular file"
		};
		if (before.size > MAX_WATCHED_BYTES) return {
			kind: "unknown",
			reason: "file grew beyond the watched size limit"
		};
		const bytes = await readFile(hostPath);
		if (bytes.length > MAX_WATCHED_BYTES) return {
			kind: "unknown",
			reason: "file grew beyond the watched size limit"
		};
		const content = bytes.toString("utf8");
		if (bytes.includes(0) || !Buffer.from(content, "utf8").equals(bytes)) return {
			kind: "unknown",
			reason: "file is binary or not lossless UTF-8 text"
		};
		const after = await lstat(hostPath);
		if (!after.isFile()) return {
			kind: "unknown",
			reason: "path ceased to be a regular file while reading"
		};
		if (before.size !== after.size || before.mtimeMs !== after.mtimeMs || before.ctimeMs !== after.ctimeMs || before.dev !== after.dev || before.ino !== after.ino || bytes.length !== after.size) return {
			kind: "unknown",
			reason: "file changed while reading"
		};
		return {
			kind: "observed",
			value: {
				content,
				size: after.size,
				mtimeMs: after.mtimeMs
			}
		};
	} catch (error) {
		return failedProbe(error);
	}
}
function failedProbe(error) {
	if (error !== null && typeof error === "object" && error.code === "ENOENT") return { kind: "missing" };
	return {
		kind: "unknown",
		reason: errorMessage$2(error)
	};
}
function errorMessage$2(error) {
	return error instanceof Error ? error.message : String(error);
}
//#endregion
//#region src/local-delete.ts
function checkAbort(signal) {
	signal?.throwIfAborted();
}
function samePath(left, right) {
	return isAbsolute(left) && isAbsolute(right) && normalize(left) === normalize(right);
}
function fail(message) {
	throw new Error(`Local deletion refused: ${message}`);
}
function isAbsent(error) {
	return error?.code === "ENOENT";
}
async function nativeInfo(path) {
	try {
		return await lstat(path);
	} catch (error) {
		if (isAbsent(error)) return void 0;
		throw error;
	}
}
function checkPolicy(ctx, session) {
	const policy = ctx.sandboxPolicy.resolve({ session });
	if (policy.mode !== "danger-full-access" && policy.mode !== "workspace-write") fail("writable sandbox policy is required");
	return policy.workspaceRoot;
}
async function checkBoundary(ctx, session, hostPath, signal) {
	const policy = ctx.sandboxPolicy.resolve({ session });
	checkPolicy(ctx, session);
	if (policy.mode === "workspace-write") {
		const root = await ctx.fs.resolve(policy.workspaceRoot, { signal });
		const target = await ctx.fs.resolve(hostPath, { signal });
		checkAbort(signal);
		if (!ctx.fs.contains(root, target)) fail("target is outside the workspace");
		const current = ctx.sandboxPolicy.resolve({ session });
		if (current.mode !== policy.mode || current.workspaceRoot !== policy.workspaceRoot) fail("sandbox policy changed");
	}
}
/**
* Validate one regular local file for rollback deletion and return its exact
* canonical absolute host path. This grants no lasting capability: deleteLocalFile
* repeats authorization. Absent files are allowed for idempotent recovery.
* Remote/shared providers must explicitly map this host path to the same process
* path; opaque targetKey values are compared, never parsed as host paths.
*/
async function authorizeLocalDelete(ctx, session, path, signal) {
	checkAbort(signal);
	const cwd = checkPolicy(ctx, session);
	if (typeof path !== "string" || !path.trim() || path.includes("\0")) fail("invalid path");
	const options = {
		cwd,
		signal
	};
	const pathInfo = await ctx.fs.lstat(path, { cwd }, signal);
	checkAbort(signal);
	if (pathInfo && pathInfo.type !== "file") fail("path is not a regular file (symlinks forbidden)");
	const target = await ctx.fs.resolve(path, options);
	checkAbort(signal);
	const hostPath = ctx.fs.processPath(target);
	if (!isAbsolute(hostPath) || hostPath.includes("\0")) fail("target is not an absolute host path");
	const mapped = ctx.fs.processPathFromHostPath(hostPath);
	if (mapped === void 0 || !samePath(mapped, hostPath)) fail("filesystem has no identical host-local mapping");
	const info = await ctx.fs.stat(target, signal);
	checkAbort(signal);
	if (info && info.type !== "file") fail("target is not a regular file");
	const again = await ctx.fs.resolve(path, options);
	checkAbort(signal);
	if (again.targetKey !== target.targetKey || !samePath(ctx.fs.processPath(again), hostPath)) fail("target identity or canonical path changed");
	const hostTarget = await ctx.fs.resolve(hostPath, options);
	checkAbort(signal);
	if (hostTarget.targetKey !== target.targetKey || !samePath(ctx.fs.processPath(hostTarget), hostPath)) fail("host mapping identifies a different target");
	await checkBoundary(ctx, session, hostPath, signal);
	return hostPath;
}
/**
* Unlink exactly one verified local regular file. Never removes directories,
* parents, symlinks, or recursive trees; ENOENT is idempotent success.
*
* IMPORTANT: native unlink is not conditional deletion. These checks narrow but
* cannot close the race between validation and unlink (including ancestor swaps
* or externally replaced content). No expected-version/content guarantee is
* offered. The rollback caller must have explicit authorization for that residual
* external-content risk and validate rollback intent before calling this helper.
*/
async function deleteLocalFile(ctx, session, path, signal) {
	const hostPath = await authorizeLocalDelete(ctx, session, path, signal);
	checkAbort(signal);
	const before = await nativeInfo(hostPath);
	checkAbort(signal);
	if (!before) return;
	if (!before.isFile() || before.isSymbolicLink()) fail("native target is not a regular file");
	const canonical = await realpath(hostPath);
	const parent = await realpath(dirname(hostPath));
	checkAbort(signal);
	if (!samePath(canonical, hostPath) || !samePath(parent, dirname(hostPath))) fail("native canonical path or parent differs from verified target");
	if (!samePath(await authorizeLocalDelete(ctx, session, path, signal), hostPath)) fail("authorized target changed before unlink");
	const finalParent = await realpath(dirname(hostPath));
	checkAbort(signal);
	if (!samePath(finalParent, parent)) fail("canonical parent changed before unlink");
	await checkBoundary(ctx, session, hostPath, signal);
	const finalInfo = await nativeInfo(hostPath);
	checkAbort(signal);
	if (!finalInfo) return;
	if (!finalInfo.isFile() || finalInfo.isSymbolicLink()) fail("native target changed type before unlink");
	if (finalInfo.dev !== before.dev || finalInfo.ino !== before.ino) fail("native target identity changed before unlink");
	checkPolicy(ctx, session);
	checkAbort(signal);
	try {
		await unlink(hostPath);
	} catch (error) {
		if (!isAbsent(error)) throw error;
	}
}
//#endregion
//#region src/core/rollback-boundary.ts
function nonnegativeInteger(value) {
	return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}
/** Compute exactly the turns and inclusive seq ranges declared revoked in the log. */
function createRollbackState(sessionId, version, events) {
	const replay = events.map((event) => ({
		type: typeof event.type === "string" ? event.type : "",
		seq: nonnegativeInteger(event.seq) ? event.seq : -1,
		data: event.data,
		surfaceOp: event.surfaceOp
	}));
	return {
		sessionId,
		version,
		turns: [...deadTurnsOf(replay)].filter((turn) => nonnegativeInteger(turn) && turn >= 1).sort((a, b) => a - b),
		ranges: replacedSurfaceRanges(replay).filter((range) => range.start <= range.end).map((range) => ({ ...range }))
	};
}
/** Serialize the session-bound machine-readable protocol. */
function stateLine(state) {
	return "状态 " + JSON.stringify(state);
}
//#endregion
//#region src/transaction-store.ts
/** Durable write-ahead journal for incomplete rollback and compensation.
* The journal is independent of withdrawn-turn checkpoint retention.
*/
function transactionFile(sessionId) {
	const root = process.env.DSH_HOME?.trim() || join(homedir(), ".dsh");
	return join(root, "storages", "dsh-rollback", "transactions-v1", `${createHash("sha256").update(sessionId).digest("hex")}.json`);
}
function loadTransaction(sessionId) {
	const path = transactionFile(sessionId);
	let text;
	try {
		text = readFileSync(path, "utf8");
	} catch (error) {
		if (error.code === "ENOENT") return null;
		throw error;
	}
	const value = JSON.parse(text);
	const seq = (value) => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
	const marker = value?.marker;
	const validMarker = marker === null || marker !== void 0 && marker.data?.role === "user" && typeof marker.data.id === "string" && marker.data.id !== "" && marker.data.source?.kind === "plugin:rollback" && Array.isArray(marker.data.content) && Array.isArray(marker.sourceEventSeqs) && marker.sourceEventSeqs.every(seq) && Array.isArray(marker.shadowed) && marker.shadowed.every(seq) && (marker.range === null || seq(marker.range?.start) && marker.range.start > 0 && seq(marker.range?.end) && marker.shadowed.length > 0 && marker.shadowed[0] === marker.range.start && marker.shadowed.at(-1) === marker.range.end);
	if (value?.format !== 1 || value.sessionId !== sessionId || typeof value.id !== "string" || value.id === "" || !Number.isSafeInteger(value.fromTurn) || value.fromTurn < 1 || !seq(value.version) || ![
		"restoring",
		"marker",
		"committed",
		"aborting"
	].includes(value.phase) || !Array.isArray(value.files) || value.files.some((file) => typeof file?.path !== "string" || file.path === "" || file.before !== null && typeof file.before !== "string" || file.after !== null && typeof file.after !== "string" || file.action !== void 0 && (![
		"restore",
		"recover",
		"delete"
	].includes(file.action) || file.action === "delete" !== (file.after === null))) || Array.isArray(value.files) && new Set(value.files.map((file) => file.path)).size !== value.files.length || !validMarker) throw new Error("恢复日志损坏，已阻止回退及模型执行；请保留日志并人工核查。");
	return value;
}
/** POSIX directory-entry barrier. Windows cannot open directories for fsync via Node;
* on Windows this journal guarantees process-crash recovery, not sudden power loss.
* Other platforms fail loudly if their filesystem cannot supply the barrier.
*/
function syncDirectory$1(path) {
	if (process.platform === "win32") return;
	const handle = openSync(path, "r");
	try {
		fsyncSync(handle);
	} finally {
		closeSync(handle);
	}
}
/** Atomic replacement; failure is loud and leaves the previous journal usable. */
function saveTransaction(transaction) {
	const path = transactionFile(transaction.sessionId);
	const directory = dirname(path);
	const missing = [];
	let ancestor = directory;
	while (!existsSync(ancestor)) {
		missing.push(ancestor);
		ancestor = dirname(ancestor);
	}
	for (const entry of missing.reverse()) {
		mkdirSync(entry);
		syncDirectory$1(dirname(entry));
	}
	const temporary = `${path}.${randomUUID()}.tmp`;
	let handle;
	try {
		handle = openSync(temporary, "wx", 384);
		writeFileSync(handle, JSON.stringify(transaction), "utf8");
		fsyncSync(handle);
		closeSync(handle);
		handle = void 0;
		renameSync(temporary, path);
		syncDirectory$1(directory);
	} finally {
		if (handle !== void 0) closeSync(handle);
		if (existsSync(temporary)) unlinkSync(temporary);
	}
}
/** Remove only after the marker's durability barrier (or full compensation). */
function clearTransaction(sessionId) {
	const path = transactionFile(sessionId);
	try {
		unlinkSync(path);
		syncDirectory$1(dirname(path));
	} catch (error) {
		if (error.code !== "ENOENT") throw error;
	}
}
//#endregion
//#region src/store.ts
/** Synchronous checkpoint storage with fsynced file appends and atomic compaction; no directory-fsync barrier is claimed. */
const KEEP_TURNS = 20;
const MAX_PATH_BYTES$1 = 16384;
const MAX_CONTENT_BYTES = 8388608;
const MAX_RECORD_BYTES = 16777216;
const MAX_ROWS$1 = 1e5;
const MAX_BASELINE_ROWS = 512;
const MAX_BASELINE_TOTAL = 67108864;
function dshHome$1() {
	return process.env.DSH_HOME?.trim() || join(homedir(), ".dsh");
}
function storageRoot$2() {
	return join(dshHome$1(), "storages", "dsh-rollback", "checkpoints-v2");
}
function encodedId$2(sessionId) {
	return Buffer.from(sessionId, "utf16le").toString("hex");
}
function sessionFile$1(sessionId) {
	return join(storageRoot$2(), "sessions", `s-${encodedId$2(sessionId)}.jsonl`);
}
function legacySessionFile(sessionId) {
	return join(storageRoot$2(), `${sessionId.replace(/[\\/:*?"<>|]/g, "_")}.jsonl`);
}
function baselineFile(sessionId) {
	return join(dshHome$1(), "storages", "dsh-rollback", "baselines-v1", `s-${encodedId$2(sessionId)}.json`);
}
function isENOENT$2(error) {
	return error !== null && typeof error === "object" && error.code === "ENOENT";
}
function errorMessage$1(error) {
	return error instanceof Error ? error.message : String(error);
}
function readText(file) {
	try {
		return readFileSync(file, "utf8");
	} catch (error) {
		if (isENOENT$2(error)) return void 0;
		throw new Error(`[dsh-rollback] unreadable durable store ${file}: ${errorMessage$1(error)}`);
	}
}
function validRecord(value, sessionId) {
	if (value === null || typeof value !== "object") return false;
	const r = value;
	return r.sessionId === sessionId && Number.isSafeInteger(r.turn) && typeof r.path === "string" && Buffer.byteLength(r.path, "utf8") <= MAX_PATH_BYTES$1 && (r.operation === "create" || r.operation === "update" || r.operation === "remove") && (r.before === null || typeof r.before === "string") && (r.after === void 0 || r.after === null || typeof r.after === "string") && (r.before === null || Buffer.byteLength(r.before, "utf8") <= MAX_CONTENT_BYTES) && (r.after === void 0 || r.after === null || Buffer.byteLength(r.after, "utf8") <= MAX_CONTENT_BYTES) && (r._id === void 0 || typeof r._id === "string") && (r.unchanged === void 0 || r.unchanged === true && typeof r.callId === "string" && r.callId.length > 0 && r.callId.length <= 1024 && r.operation === "update" && r.before === r.after);
}
function recordKey(record) {
	return record._id ?? createHash("sha256").update(JSON.stringify([
		record.sessionId,
		record.turn,
		record.path,
		record.operation,
		record.before,
		record.after ?? null
	])).digest("hex");
}
function readRowsFrom(file, sessionId) {
	const text = readText(file);
	const rows = [];
	let corrupt = 0;
	if (text === void 0) return {
		rows,
		corrupt
	};
	for (const line of text.split("\n")) {
		if (line.trim() === "") continue;
		if (Buffer.byteLength(line, "utf8") > MAX_RECORD_BYTES || rows.length >= MAX_ROWS$1) {
			corrupt += 1;
			continue;
		}
		let parsed;
		try {
			parsed = JSON.parse(line);
		} catch {
			corrupt += 1;
			continue;
		}
		if (parsed !== null && typeof parsed === "object" && typeof parsed.sessionId === "string" && parsed.sessionId !== sessionId) continue;
		if (validRecord(parsed, sessionId)) rows.push(parsed);
		else corrupt += 1;
	}
	return {
		rows,
		corrupt
	};
}
function readSession(sessionId, report) {
	const legacy = readRowsFrom(legacySessionFile(sessionId), sessionId);
	const primary = readRowsFrom(sessionFile$1(sessionId), sessionId);
	const corrupt = legacy.corrupt + primary.corrupt;
	if (corrupt > 0) {
		const message = `[dsh-rollback] checkpoints: ${corrupt} corrupt line(s) for session ${sessionId}; rollback replay refused and original sidecars retained`;
		report?.(message);
		throw new Error(message);
	}
	const rows = [];
	const seenIds = /* @__PURE__ */ new Set();
	const legacyCopies = /* @__PURE__ */ new Map();
	const migrationKey = (record) => JSON.stringify([
		record.sessionId,
		record.turn,
		record.path,
		record.operation,
		record.before,
		record.after !== void 0,
		record.after ?? null,
		record.unchanged ?? false,
		record.callId ?? null
	]);
	const push = (record) => {
		if (record._id !== void 0) {
			if (seenIds.has(record._id)) return;
			seenIds.add(record._id);
		}
		rows.push(record);
	};
	for (const record of legacy.rows) {
		push(record);
		if (record._id === void 0) {
			const key = migrationKey(record);
			legacyCopies.set(key, (legacyCopies.get(key) ?? 0) + 1);
		}
	}
	for (const record of primary.rows) {
		if (record._id === void 0) {
			const key = migrationKey(record);
			const copies = legacyCopies.get(key) ?? 0;
			if (copies > 0) {
				legacyCopies.set(key, copies - 1);
				continue;
			}
		}
		push(record);
	}
	return {
		rows,
		hasLegacy: legacy.rows.length > 0
	};
}
/** Flush file bytes before rename. No parent-directory fsync barrier is claimed on Windows. */
function writeAtomic$2(file, text) {
	mkdirSync(dirname(file), { recursive: true });
	const temp = `${file}.${randomUUID()}.tmp`;
	let fd;
	try {
		fd = openSync(temp, "wx");
		writeFileSync(fd, text, "utf8");
		fsyncSync(fd);
		closeSync(fd);
		fd = void 0;
		renameSync(temp, file);
	} finally {
		if (fd !== void 0) closeSync(fd);
		try {
			unlinkSync(temp);
		} catch {}
	}
}
/** Throw every write/flush failure so the Host can poison unsafe rollback readiness. */
function appendCheckpoint(record) {
	const file = sessionFile$1(record.sessionId);
	mkdirSync(dirname(file), { recursive: true });
	const fd = openSync(file, "a");
	try {
		writeFileSync(fd, JSON.stringify({
			...record,
			_id: randomUUID()
		}) + "\n", "utf8");
		fsyncSync(fd);
	} finally {
		closeSync(fd);
	}
}
function loadCallCoverage(sessionId) {
	const coverage = /* @__PURE__ */ new Map();
	for (const row of readSession(sessionId).rows) {
		let turn = coverage.get(row.turn);
		if (turn === void 0) {
			turn = {
				calls: /* @__PURE__ */ new Set(),
				legacyPaths: /* @__PURE__ */ new Set(),
				paths: /* @__PURE__ */ new Map()
			};
			coverage.set(row.turn, turn);
		}
		let path = turn.paths.get(row.path);
		if (path === void 0) {
			path = {
				calls: /* @__PURE__ */ new Set(),
				legacyCount: 0
			};
			turn.paths.set(row.path, path);
		}
		if (row.callId !== void 0) {
			turn.calls.add(row.callId);
			path.calls.add(row.callId);
		} else if (!row.unchanged) {
			turn.legacyPaths.add(row.path);
			path.legacyCount += 1;
		}
	}
	return coverage;
}
function loadCheckpoints(sessionId, skipTurns, report) {
	const { rows, hasLegacy } = readSession(sessionId, report);
	const out = /* @__PURE__ */ new Map();
	let maxTurn = 0;
	for (const row of rows) maxTurn = Math.max(maxTurn, row.turn);
	const cutoff = maxTurn - KEEP_TURNS + 1;
	const dropped = (row) => row.turn < cutoff || skipTurns?.has(row.turn) === true;
	let pruned = 0;
	for (const row of rows) {
		if (dropped(row)) {
			pruned += 1;
			continue;
		}
		if (row.unchanged) continue;
		let byPath = out.get(row.turn);
		if (byPath === void 0) {
			byPath = /* @__PURE__ */ new Map();
			out.set(row.turn, byPath);
		}
		const after = row.operation === "remove" && row.after !== void 0 ? null : row.after;
		const previous = byPath.get(row.path);
		if (previous === void 0) byPath.set(row.path, {
			operation: row.operation,
			before: row.before,
			...after !== void 0 ? { after } : {}
		});
		else {
			const { after: _previousAfter, ...baseline } = previous;
			byPath.set(row.path, {
				...baseline,
				...after !== void 0 ? { after } : {}
			});
		}
	}
	if (pruned > 0 || hasLegacy) {
		const kept = rows.filter((row) => !dropped(row));
		try {
			writeAtomic$2(sessionFile$1(sessionId), kept.map((row) => JSON.stringify(row)).join("\n") + (kept.length > 0 ? "\n" : ""));
		} catch (error) {
			report?.(`[dsh-rollback] checkpoints: atomic compaction failed for session ${sessionId}; original sidecar retained (${errorMessage$1(error)})`);
			throw error;
		}
	}
	if (pruned > 0) report?.(`[dsh-rollback] checkpoints: dropped ${pruned} record(s) (stale or from rolled-back turns) for session ${sessionId}`);
	return out;
}
function readBaseline(sessionId) {
	const result = /* @__PURE__ */ new Map();
	const text = readText(baselineFile(sessionId));
	if (text === void 0) return result;
	const parsed = JSON.parse(text);
	if (!Array.isArray(parsed) || parsed.length > MAX_BASELINE_ROWS) throw new Error(`[dsh-rollback] corrupt rollback baseline for ${sessionId}`);
	let totalBytes = 0;
	for (const value of parsed) {
		if (value === null || typeof value !== "object") throw new Error(`[dsh-rollback] corrupt rollback baseline for ${sessionId}`);
		const row = value;
		if (typeof row.path !== "string" || Buffer.byteLength(row.path, "utf8") > MAX_PATH_BYTES$1 || row.content !== null && typeof row.content !== "string" || typeof row.content === "string" && (Buffer.byteLength(row.content, "utf8") > MAX_CONTENT_BYTES || (totalBytes += Buffer.byteLength(row.content, "utf8")) > MAX_BASELINE_TOTAL) || row.checkpointKeys !== void 0 && (!Array.isArray(row.checkpointKeys) || row.checkpointKeys.length > MAX_ROWS$1 || row.checkpointKeys.some((key) => typeof key !== "string"))) throw new Error(`[dsh-rollback] corrupt rollback baseline for ${sessionId}`);
		result.set(row.path, {
			path: row.path,
			content: row.content,
			checkpointKeys: row.checkpointKeys
		});
	}
	return result;
}
/** Persist exact restored state separately from checkpoints and dead-turn filtering. */
function saveRollbackBaseline(sessionId, outcomes) {
	const merged = readBaseline(sessionId);
	const rows = readSession(sessionId).rows;
	for (const outcome of outcomes) merged.set(outcome.path, {
		path: outcome.path,
		content: outcome.content,
		checkpointKeys: rows.filter((row) => row.path === outcome.path).map(recordKey)
	});
	writeAtomic$2(baselineFile(sessionId), JSON.stringify([...merged.values()]) + "\n");
}
function loadWatched(sessionId, skipTurns) {
	const watched = /* @__PURE__ */ new Map();
	const rows = readSession(sessionId).rows;
	const baselines = readBaseline(sessionId);
	const baselineKeys = /* @__PURE__ */ new Map();
	for (const baseline of baselines.values()) baselineKeys.set(baseline.path, baseline.checkpointKeys === void 0 ? void 0 : new Set(baseline.checkpointKeys));
	for (const row of rows) {
		if (row.unchanged || skipTurns?.has(row.turn) === true) continue;
		const baseline = baselines.get(row.path);
		const keys = baselineKeys.get(row.path);
		if (baseline !== void 0 && (keys === void 0 || keys.has(recordKey(row)))) continue;
		const previous = watched.get(row.path);
		if (previous !== void 0 && previous.turn !== null && previous.turn > row.turn) continue;
		if (row.operation === "remove") watched.set(row.path, {
			content: previous?.content ?? row.before,
			turn: row.turn,
			missing: true
		});
		else watched.set(row.path, {
			content: row.after !== void 0 ? row.after : null,
			turn: row.turn,
			missing: false
		});
	}
	for (const baseline of baselines.values()) if (!watched.has(baseline.path)) watched.set(baseline.path, {
		content: baseline.content,
		turn: null,
		missing: baseline.content === null
	});
	return watched;
}
//#endregion
//#region src/rescue-store.ts
/** Durable files-only rescue points for successfully committed rollbacks. */
const MAX_FILES = 256;
const MAX_POINTS = 128;
const MAX_CONTENT = 8388608;
const MAX_TOTAL = 67108864;
function root() {
	return join(process.env.DSH_HOME?.trim() || join(homedir(), ".dsh"), "storages", "dsh-rollback", "rescues-v1");
}
function sessionDir(sessionId) {
	return join(root(), createHash("sha256").update(sessionId).digest("hex"));
}
function fileOf(sessionId, id) {
	return join(sessionDir(sessionId), `${createHash("sha256").update(id).digest("hex")}.json`);
}
function isENOENT$1(error) {
	return error !== null && typeof error === "object" && error.code === "ENOENT";
}
function isDirectory(path) {
	try {
		return statSync(path).isDirectory();
	} catch (error) {
		if (isENOENT$1(error)) return false;
		throw error;
	}
}
function syncDirectory(path) {
	if (process.platform === "win32") return;
	const handle = openSync(path, "r");
	try {
		fsyncSync(handle);
	} finally {
		closeSync(handle);
	}
}
function writeAtomic$1(path, text) {
	const directory = dirname(path);
	const missing = [];
	let ancestor = directory;
	while (!isDirectory(ancestor)) {
		missing.push(ancestor);
		ancestor = dirname(ancestor);
	}
	for (const entry of missing.reverse()) {
		mkdirSync(entry);
		syncDirectory(dirname(entry));
	}
	const temporary = `${path}.${randomUUID()}.tmp`;
	let handle;
	try {
		handle = openSync(temporary, "wx", 384);
		writeFileSync(handle, text, "utf8");
		fsyncSync(handle);
		closeSync(handle);
		handle = void 0;
		renameSync(temporary, path);
		syncDirectory(directory);
	} finally {
		if (handle !== void 0) closeSync(handle);
		try {
			unlinkSync(temporary);
		} catch {}
	}
}
function utf8Size(value) {
	return Buffer.byteLength(value, "utf8");
}
function canonical(value) {
	if (value === null || typeof value !== "object") return JSON.stringify(value);
	if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
	return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${canonical(value[key])}`).join(",")}}`;
}
function validatePoint(value, sessionId) {
	if (value === null || typeof value !== "object") return false;
	const r = value;
	const files = r.files;
	if (r.format !== 1 || r.sessionId !== sessionId || typeof r.id !== "string" || r.id === "" || !Number.isSafeInteger(r.fromTurn) || r.fromTurn < 1 || !Number.isSafeInteger(r.versionBefore) || r.versionBefore < 0 || r.markerId !== null && typeof r.markerId !== "string" || typeof r.committedAt !== "string" || !Array.isArray(files) || files.length > MAX_FILES) return false;
	let total = 0;
	const paths = /* @__PURE__ */ new Set();
	for (const item of files) {
		if (item === null || typeof item !== "object") return false;
		const f = item;
		if (typeof f.path !== "string" || f.path === "" || paths.has(f.path) || f.before !== null && typeof f.before !== "string" || f.after !== null && typeof f.after !== "string") return false;
		paths.add(f.path);
		for (const content of [f.before, f.after]) if (typeof content === "string") {
			const bytes = utf8Size(content);
			if (bytes > MAX_CONTENT) return false;
			total += bytes;
		}
	}
	return total <= MAX_TOTAL;
}
function pointNames(sessionId) {
	const directory = sessionDir(sessionId);
	try {
		return readdirSync(directory).filter((name) => name.endsWith(".json"));
	} catch (error) {
		if (isENOENT$1(error)) return [];
		throw new Error(`救援点目录不可读：${directory}；${String(error)}`);
	}
}
/** Validate all deterministic rescue constraints before any rollback I/O. */
function validateRescuePoint(point) {
	if (!validatePoint(point, point.sessionId)) throw new Error("救援点格式无效，未清理恢复日志。");
	const existing = pointNames(point.sessionId);
	const target = `${createHash("sha256").update(point.id).digest("hex")}.json`;
	if (existing.length > MAX_POINTS || existing.length === MAX_POINTS && !existing.includes(target)) throw new Error(`救援点数量超过上限 ${MAX_POINTS}；未开始回退。`);
	const path = fileOf(point.sessionId, point.id);
	try {
		const current = JSON.parse(readFileSync(path, "utf8"));
		if (!validatePoint(current, point.sessionId) || canonical(current) !== canonical(point)) throw new Error(`救援点 ${point.id} 已存在但内容不一致，拒绝覆盖；恢复日志将保留。`);
	} catch (error) {
		if (!isENOENT$1(error)) throw error;
	}
}
/** Save once, allowing an exact semantic idempotent retry but never replacing a conflict. */
function saveRescue(point) {
	validateRescuePoint(point);
	const path = fileOf(point.sessionId, point.id);
	try {
		const existing = JSON.parse(readFileSync(path, "utf8"));
		if (!validatePoint(existing, point.sessionId) || canonical(existing) !== canonical(point)) throw new Error(`救援点 ${point.id} 已存在但内容不一致，拒绝覆盖；恢复日志将保留。`);
		return;
	} catch (error) {
		if (!isENOENT$1(error)) throw error;
	}
	writeAtomic$1(path, JSON.stringify(point) + "\n");
}
function loadRescues(sessionId) {
	const directory = sessionDir(sessionId);
	let names;
	try {
		names = readdirSync(directory);
	} catch (error) {
		if (isENOENT$1(error)) return [];
		throw error;
	}
	if (names.filter((name) => name.endsWith(".json")).length > MAX_POINTS) throw new Error(`救援点数量超过上限 ${MAX_POINTS}；已拒绝忽略。`);
	const points = [];
	for (const name of names.filter((name) => name.endsWith(".json")).sort()) {
		const path = join(directory, name);
		let value;
		try {
			value = JSON.parse(readFileSync(path, "utf8"));
		} catch (error) {
			throw new Error(`救援点不可读：${path}；${String(error)}`);
		}
		if (!validatePoint(value, sessionId) || name !== `${createHash("sha256").update(value.id).digest("hex")}.json`) throw new Error(`救援点损坏：${path}；已拒绝忽略。`);
		points.push(value);
	}
	return points.sort((a, b) => a.committedAt.localeCompare(b.committedAt) || a.id.localeCompare(b.id));
}
Object.freeze({
	maxFiles: MAX_FILES,
	maxPoints: MAX_POINTS,
	maxContentBytes: MAX_CONTENT,
	maxTotalBytes: MAX_TOTAL
});
function discardRescue(point) {
	const path = fileOf(point.sessionId, point.id);
	try {
		unlinkSync(path);
		syncDirectory(dirname(path));
	} catch (error) {
		if (!isENOENT$1(error)) throw error;
	}
}
//#endregion
//#region src/recovery-gap-store.ts
/** Durable synchronous store for tool recovery gaps; records are never aged or pruned. */
const MAX_ID_BYTES = 1024;
const MAX_TOOL_BYTES = 1024;
const MAX_PATH_BYTES = 16384;
const MAX_ROWS = 1e5;
const MAX_FILE_BYTES = 16777216;
const GAP_KEYS = [
	"format",
	"sessionId",
	"turn",
	"callId",
	"tool",
	"expectedPath",
	"reportedPath",
	"stage"
];
function dshHome() {
	return process.env.DSH_HOME?.trim() || join(homedir(), ".dsh");
}
function storageRoot$1() {
	return join(dshHome(), "storages", "dsh-rollback", "recovery-gaps-v1");
}
function encodedId$1(sessionId) {
	return Buffer.from(sessionId, "utf16le").toString("hex");
}
function sessionFile(sessionId) {
	return join(storageRoot$1(), `s-${encodedId$1(sessionId)}.json`);
}
function isENOENT(error) {
	return error !== null && typeof error === "object" && error.code === "ENOENT";
}
function errorMessage(error) {
	return error instanceof Error ? error.message : String(error);
}
function bytes(value) {
	return Buffer.byteLength(value, "utf8");
}
function invalid(message) {
	return /* @__PURE__ */ new Error(`[dsh-rollback] recovery gaps: ${message}`);
}
function validString(value, limit) {
	return typeof value === "string" && value.length > 0 && bytes(value) <= limit;
}
function hasOnlyGapKeys(value) {
	return Object.keys(value).length === GAP_KEYS.length && GAP_KEYS.every((key) => Object.prototype.hasOwnProperty.call(value, key));
}
function validGap(value, sessionId) {
	if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
	const gap = value;
	if (!hasOnlyGapKeys(gap)) return false;
	return gap.format === 1 && gap.sessionId === sessionId && validString(gap.sessionId, MAX_ID_BYTES) && typeof gap.turn === "number" && Number.isSafeInteger(gap.turn) && gap.turn > 0 && validString(gap.callId, MAX_ID_BYTES) && validString(gap.tool, MAX_TOOL_BYTES) && validString(gap.expectedPath, MAX_PATH_BYTES) && validString(gap.reportedPath, MAX_PATH_BYTES) && gap.expectedPath !== gap.reportedPath && (gap.stage === "dispatch" || gap.stage === "result");
}
function validateGap(gap) {
	if (!validGap(gap, gap?.sessionId)) throw invalid("invalid recovery gap");
}
function sameGap(left, right) {
	return left.format === right.format && left.sessionId === right.sessionId && left.turn === right.turn && left.callId === right.callId && left.tool === right.tool && left.expectedPath === right.expectedPath && left.reportedPath === right.reportedPath && left.stage === right.stage;
}
function readGaps(sessionId) {
	const file = sessionFile(sessionId);
	let size;
	try {
		size = statSync(file).size;
	} catch (error) {
		if (isENOENT(error)) return [];
		throw invalid(`unreadable durable store ${file}: ${errorMessage(error)}`);
	}
	if (!Number.isSafeInteger(size) || size > MAX_FILE_BYTES) throw invalid(`recovery gap file exceeds ${MAX_FILE_BYTES} bytes: ${file}`);
	let text;
	try {
		text = readFileSync(file, "utf8");
	} catch (error) {
		throw invalid(`unreadable durable store ${file}: ${errorMessage(error)}`);
	}
	if (bytes(text) > MAX_FILE_BYTES) throw invalid(`recovery gap file exceeds ${MAX_FILE_BYTES} bytes: ${file}`);
	let parsed;
	try {
		parsed = JSON.parse(text);
	} catch (error) {
		throw invalid(`corrupt recovery gap file ${file}: ${errorMessage(error)}`);
	}
	if (!Array.isArray(parsed) || parsed.length > MAX_ROWS) throw invalid(`corrupt recovery gap file ${file}`);
	const rows = [];
	const byOperation = /* @__PURE__ */ new Map();
	for (const value of parsed) {
		if (!validGap(value, sessionId)) throw invalid(`corrupt recovery gap row for session ${sessionId}`);
		const gap = value;
		const key = `${gap.turn}\u0000${gap.callId}`;
		const prior = byOperation.get(key);
		if (prior !== void 0) {
			if (!sameGap(prior, gap)) throw invalid(`conflicting duplicate recovery gap for ${sessionId}, turn ${gap.turn}, call ${gap.callId}`);
			continue;
		}
		byOperation.set(key, gap);
		rows.push(gap);
	}
	return rows;
}
/** Flush a complete snapshot before replacing the durable file. */
function writeAtomic(file, text) {
	if (bytes(text) > MAX_FILE_BYTES) throw invalid(`recovery gap file exceeds ${MAX_FILE_BYTES} bytes`);
	mkdirSync(dirname(file), { recursive: true });
	const temporary = `${file}.${randomUUID()}.tmp`;
	let handle;
	try {
		handle = openSync(temporary, "wx");
		writeFileSync(handle, text, "utf8");
		fsyncSync(handle);
		closeSync(handle);
		handle = void 0;
		renameSync(temporary, file);
	} finally {
		if (handle !== void 0) closeSync(handle);
		try {
			unlinkSync(temporary);
		} catch {}
	}
}
function appendRecoveryGap(gap) {
	validateGap(gap);
	const rows = readGaps(gap.sessionId);
	if (rows.find((row) => row.turn === gap.turn && row.callId === gap.callId) !== void 0) return;
	rows.push(gap);
	const text = JSON.stringify(rows) + "\n";
	if (bytes(text) > MAX_FILE_BYTES || rows.length > MAX_ROWS) throw invalid("recovery gap store limit exceeded");
	writeAtomic(sessionFile(gap.sessionId), text);
}
function loadRecoveryGaps(sessionId, skipTurns) {
	if (!validString(sessionId, MAX_ID_BYTES)) throw invalid("invalid recovery gap session id");
	return readGaps(sessionId).filter((row) => skipTurns?.has(row.turn) !== true);
}
/** Resolve the session through the Agent's public, branded session identity. */
function sessionOf(ctx, exec) {
	const id = exec.agent?.id;
	return typeof id === "string" ? ctx.sessions.get(id) : void 0;
}
function isReadOnlyFileDispatch(name, input) {
	if ([
		"read",
		"read_image",
		"glob",
		"grep",
		"working_directory",
		"web_search",
		"web_fetch",
		"load_workspace_dependencies",
		"cordis_inspect_list",
		"cordis_inspect_query",
		"job_list",
		"job_output",
		"get_goal",
		"list_agents",
		"ask_user_question",
		"present",
		"skill",
		"todo_write"
	].includes(name ?? "")) return true;
	if (name !== "str_replace_editor" && name !== "plugin_manager") return false;
	try {
		const args = typeof input === "string" ? JSON.parse(input) : input;
		return name === "str_replace_editor" ? args?.command === "view" : [
			"list_plugins",
			"list_bundles",
			"list_version_exemptions"
		].includes(String(args?.action));
	} catch {
		return false;
	}
}
function isDirectFileDispatch(name) {
	return [
		"write",
		"edit",
		"str_replace_editor"
	].includes(name ?? "");
}
function rescueCommittedAt(transactionId) {
	const match = /^rollback-truncation-(\d+)-/.exec(transactionId);
	const timestamp = match === null ? 0 : Number(match[1]);
	return Number.isSafeInteger(timestamp) && timestamp > 0 ? new Date(timestamp).toISOString() : transactionId;
}
/** Human/machine one-line summary of a rollback plan. */
function summarize(plan, options = {}) {
	const restored = plan.restored.filter((f) => f.action === "restore").length;
	const recovered = plan.restored.filter((f) => f.action === "recover").length;
	const deleted = plan.restored.filter((f) => f.action === "delete").length;
	const parts = [];
	if (restored > 0) parts.push(`${restored} 个文件恢复`);
	if (recovered > 0) parts.push(`${recovered} 个文件找回`);
	if (deleted > 0) parts.push(`${deleted} 个新建文件删除`);
	const removedDirs = options.removedDirs ?? [];
	if (removedDirs.length > 0) parts.push(`${removedDirs.length} 个空目录删除`);
	if (plan.skipped.length > 0) {
		const detail = plan.skipped.map((s) => `${s.path}（${s.reason}）`).join("；");
		parts.push(`${plan.skipped.length} 个文件恢复依据不完整：${detail}`);
	}
	const filePart = parts.length > 0 ? parts.join("，") : "无文件变更";
	const truncatePart = plan.truncation === null ? "无对话可截断" : "已截断对话";
	return `已回退到第 ${plan.fromTurn} 轮发起前：${filePart}；${truncatePart}。`;
}
/** A fresh id for the replacement checkpoint node. */
function markerMessageId() {
	return `rollback-truncation-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}
/**
* The session as the pure truncation planner sees it.
*
* The bare cast is NOT enough, and this is the same defect class as the one
* {@link eventsOf} fixes: `SessionView.events` has no counterpart on a 0.1.5
* session (its log is private), so handing the pure planner the session itself
* gives it `undefined` and `turnStartSeqFor`'s `for (const event of view.events)`
* throws `TypeError: view.events is not iterable` — on the plugin's OWN
* `/rollback preview` and `/rollback` paths. The view is therefore built rather
* than asserted: events through the accessor the installed build ships, surface
* read live.
* @param session - the session to view.
* @returns the structural view the pure planner consumes.
*/
function viewOf(session) {
	return {
		events: eventsOf(session),
		surface: session.surface
	};
}
/**
* The rollback boundary of one session, as the client reads it.
*
* Computed HERE, on the host, because the host is the party that can always read the
* durable log: measured 2026-10-04, a session whose slice held 177 nodes and 46 flow rows
* reported no rollback marker at all while its log carried three, so every window the
* client derived from those markers was empty and nothing was ever hidden — not the
* transcript, not the turn ladder. The boundary needs neither the marker node nor a
* readable slice, only the log and the current surface, both available here.
*
* Standing is decided by the SURFACE: a marker a later marker replaced is gone from the
* model-visible surface, and its range went with it.
* @param session - the session to read.
* @returns the machine-readable boundary line (see `boundaryLine`).
*/
function boundaryTextOf(session) {
	const events = eventsOf(session);
	return stateLine(createRollbackState(String(session.id), semanticVersion(events), events));
}
/** Command receipts are not conversational changes and must not invalidate their own preview. */
function semanticVersion(events) {
	let version = 0;
	for (const event of events) if (event.type !== "command/run" && event.type !== "command/done") version = Math.max(version, event.seq ?? 0);
	return version;
}
/** A refused model attempt consumes inbox entries but never reaches the surface.
* Permit only complete blocked-turn envelopes; queued input or any real activity
* still invalidates a transaction. The preview version remains strictly monotonic.
*/
function transactionFresh(session, version, pendingMarker) {
	const tail = eventsOf(session).filter((event) => event.seq > version && event.type !== "command/run" && event.type !== "command/done");
	if (pendingMarker !== void 0 && pendingMarker.range !== null) for (let index = tail.length - 1; index >= 0; index--) {
		const event = tail[index];
		if (event.type !== "compaction/prune") continue;
		const price = event.data;
		if (event.surfaceOp !== void 0 || price?.shadowedRange?.start !== pendingMarker.range.start || price?.shadowedRange?.end !== pendingMarker.range.end || !Array.isArray(price.shadowedSeqs) || price.shadowedSeqs.length !== pendingMarker.shadowed.length || !price.shadowedSeqs.every((seq, offset) => seq === pendingMarker.shadowed[offset]) || !Number.isSafeInteger(price.shadowedTokenCount) || price.shadowedTokenCount < 0) return false;
		tail.splice(index, 1);
	}
	if (tail.length === 0) return true;
	let turn;
	let blocked = 0;
	let inboxDelta = 0;
	for (const event of tail) {
		if (event.type === "agent/inbox/spliced") {
			const data = event.data;
			const removed = data?.removedCount === void 0 ? 0 : data.removedCount;
			if (data?.target !== "next-turn" || !Array.isArray(data.inserted) || !Number.isSafeInteger(removed) || removed < 0) return false;
			inboxDelta += data.inserted.length - removed;
			if (inboxDelta < 0) return false;
			continue;
		}
		if (event.type === "turn/start" && turn === void 0) {
			turn = event.data?.turn;
			continue;
		}
		if (event.type === "turn/end" && turn !== void 0 && event.data?.turn === turn && event.data?.reason?.kind === "blocked") {
			turn = void 0;
			blocked++;
			continue;
		}
		return false;
	}
	return blocked > 0 && turn === void 0 && inboxDelta === 0 && tail.at(-1)?.type === "turn/end";
}
/**
* Append the rollback marker, spelling its surface op the way the INSTALLED
* framework accepts.
*
* 0.1.5 renamed the op's range ends to `startSeq`/`endSeq` and validates the key
* set exactly, so the older `start`/`end` spelling the plugin used to write is
* refused with `carries an invalid replace surfaceOp` — the marker never landed,
* and with it the whole point of a rollback. `withReplaceSurfaceOpFallback` tries
* the modern spelling and retries with the legacy one only on that refusal, which
* persists nothing (see its doc for the `log.push`-comes-after-validation
* evidence). This is the one place the union is narrowed to the framework's own
* `SurfaceOp`; the shape itself is decided and tested in the core.
*
* A plan with NO range (`plan.range === null`) is the degenerate outcome of the
* system-prompt clamp: the rollback's only shadowed node was the protected system
* prompt, so there is nothing to replace. It is appended as a plain surface
* append — `'append'` is a `SurfaceOp` on every supported build, and the two
* remaining spellings are both impossible: a `replace` over node 0 is what the
* framework refuses, and omitting the marker entirely is refused too
* (`session event "user/message" is surface-eligible and requires a surfaceOp
* marker`, `dsh-session/lib/index.js:276`). No `sourceEventSeqs` rides this
* append: the framework demands a non-empty list when the key is present
* (`:289`), and an append shadows nothing to cite.
* @param session - the session to append to.
* @param plan - the planned marker.
* @returns the logged marker event, for the surface tail to follow.
* @throws whatever the append threw, when neither spelling is accepted.
*/
function appendRollbackMarker(session, plan) {
	const range = plan.range;
	if (range === null) return session.append("user/message", plan.data, { surfaceOp: "append" });
	return withReplaceSurfaceOpFallback(range, (surfaceOp) => session.append("user/message", plan.data, {
		surfaceOp,
		sourceEventSeqs: [...plan.sourceEventSeqs]
	}));
}
/**
* The paths one session's sidecar holds — everything worth watching.
*
* The sidecar is the durable record of what the file tools touched, so it is also
* the list a restarted process should keep re-checking.
* @param sessionId - the session.
* @returns distinct display paths, in no particular order.
*/
/**
* The session's event log, through the accessor this framework build ships.
*
* 0.1.5 made the log private and exposes `snapshotEvents()`; <=0.1.1 handed the
* array out as `session.events`. This is not cosmetic: reading a missing
* accessor throws, and this code runs inside the `session/created` observer, so
* the throw made the HOST's own session resume fail — every affected session
* rendered an empty transcript ("resume failed for session … TypeError: events is
* not iterable"), which is a far worse outcome than any bug in this plugin's own
* features. An unreadable log now disables rollback for that session while lifecycle
* listeners contain the failure, rather than presenting an invented empty history.
* @param session - the session whose log to read.
* @returns the events, oldest first; throws when they cannot be read.
*/
function eventsOf(session) {
	if (typeof session?.snapshotEvents === "function") {
		const events = session.snapshotEvents();
		if (Array.isArray(events)) return events;
	} else if (Array.isArray(session?.events)) return session.events;
	throw new Error("会话日志不可读，已禁止回退。");
}
function watchablePaths(sessionId, skipTurns, report) {
	const paths = /* @__PURE__ */ new Set();
	for (const byPath of loadCheckpoints(sessionId, skipTurns, report).values()) for (const [path, record] of byPath) if (record.operation !== "remove") paths.add(path);
	return [...paths];
}
/** The rollback service: capture + preview + execute, keyed by live session. */
const lockKey = Symbol.for("@domitor-syh/dsh-rollback/active-v1");
const shared = globalThis;
const GLOBAL_ACTIVE = shared[lockKey] ??= /* @__PURE__ */ new Set();
var RollbackService = class {
	ctx;
	folds = /* @__PURE__ */ new WeakMap();
	/** Copy-before-Write carrier for `str_replace_editor`, keyed by call id. */
	pendingBefore = /* @__PURE__ */ new Map();
	/** Original dispatch identity survives post-hooks, including a final error. */
	directCalls = /* @__PURE__ */ new Map();
	/** Target-only evidence captured before post-execute can reject committed I/O. */
	directEffects = /* @__PURE__ */ new Map();
	/** Watchdog for registered files, compared only within mutating dispatch windows. */
	rescan;
	/**
	* Turns the log proves a rollback already removed, per session.
	*
	* Their sidecar records describe state that no longer exists — their file changes
	* were undone — so both the watch list and the known-content map must ignore them.
	* Without this, files an earlier rollback correctly deleted come back as "missing"
	* findings on the CURRENT turn and a later rollback resurrects them.
	*/
	deadTurns = /* @__PURE__ */ new Map();
	active = GLOBAL_ACTIVE;
	lifetime = new AbortController();
	sessionLifetimes = /* @__PURE__ */ new WeakMap();
	operationSignal(session, signal) {
		let controller = this.sessionLifetimes.get(session);
		if (controller === void 0) {
			controller = new AbortController();
			this.sessionLifetimes.set(session, controller);
		}
		return AbortSignal.any([
			this.lifetime.signal,
			controller.signal,
			...signal === void 0 ? [] : [signal]
		]);
	}
	durabilityFailures = /* @__PURE__ */ new Map();
	observations = /* @__PURE__ */ new Map();
	/** Last authoritative file-tool version; content comparison remains the restart fallback. */
	toolVersions = /* @__PURE__ */ new Map();
	async observed(sessionId) {
		await this.observations.get(sessionId);
	}
	/**
	* Queue a finite, fail-closed scan of paths already registered by file-tool
	* observations or durable baselines. This is deliberately not a shell parser
	* or a workspace watcher: detached jobs, user terminals, and unregistered new
	* paths remain outside the evidence boundary.
	*/
	queuePostDispatchScan(session, turn, snapshot) {
		const sessionId = String(session.id);
		if (turn === null || this.pending(sessionId)) return Promise.resolve();
		const task = (this.observations.get(sessionId) ?? Promise.resolve()).then(() => this.pending(sessionId) ? void 0 : this.rescan.finishDispatch(sessionId, turn, snapshot)).then(() => void 0, (error) => {
			diagnose(this.ctx, "warn", "[dsh-rollback] post-dispatch boundary scan failed; rollback coverage is unknown:", error);
		}).finally(() => {
			if (this.observations.get(sessionId) === task) this.observations.delete(sessionId);
		});
		this.observations.set(sessionId, task);
		return task;
	}
	versionOf(session) {
		return semanticVersion(eventsOf(session));
	}
	persist(record) {
		try {
			appendCheckpoint(record);
		} catch (error) {
			this.durabilityFailures.set(record.sessionId, String(error));
			throw error;
		}
	}
	/** Keep a mismatch out of file receipts; only a failed durable write poisons the session. */
	recordTargetGap(source, callId, tool, expectedPath, reportedPath, stage) {
		const sessionId = String(source.session.id);
		try {
			if (source.turn === null) throw new Error("目标不一致的文件调用缺少原始轮次，无法记录恢复缺口。");
			appendRecoveryGap({
				format: 1,
				sessionId,
				turn: source.turn,
				callId,
				tool,
				expectedPath,
				reportedPath,
				stage
			});
			diagnose(this.ctx, "warn", `[dsh-rollback] target mismatch recorded for turn ${source.turn}, call ${callId}; only rollbacks crossing this gap are blocked`);
		} catch (error) {
			this.durabilityFailures.set(sessionId, String(error));
			diagnose(this.ctx, "warn", "[dsh-rollback] recovery gap persistence failed; rollback disabled:", error);
		}
	}
	recoveryGaps(session) {
		return loadRecoveryGaps(String(session.id), deadTurnsOf(eventsOf(session)));
	}
	/** Retained targets whose rollback suffix contains no live recovery gap. */
	availableTurns(session) {
		const lastGap = this.recoveryGaps(session).reduce((last, gap) => Math.max(last, gap.turn), 0);
		return this.foldFor(session).snapshots().map((cp) => cp.turn).filter((turn) => turn > lastGap);
	}
	/** Every rollback restores a suffix; a known gap blocks only suffixes containing its turn. */
	assertGapFree(session, fromTurn, recovering = false) {
		const gaps = this.recoveryGaps(session).filter((gap) => gap.turn >= fromTurn);
		if (gaps.length === 0) return;
		const lastGap = gaps.reduce((last, gap) => Math.max(last, gap.turn), 0);
		const available = this.foldFor(session).snapshots().map((cp) => cp.turn).filter((turn) => turn > lastGap);
		const details = gaps.slice(0, 5).map((gap) => `第 ${gap.turn} 轮 ${gap.tool}（调用 ${gap.callId}）：${gap.expectedPath} → ${gap.reportedPath}`).join("；");
		const alternative = available.length === 0 ? "当前保留范围内还没有位于缺口之后的可回退轮次。" : `可以改选缺口之后的第 ${available.join("、")} 轮作为回退起点。`;
		throw new Error(`${recovering ? "恢复事务跨过文件恢复缺口，已停止继续恢复；请 /rollback abort 补偿已执行的文件操作" : "本次回退跨过文件恢复缺口，未改动文件或对话"}：${details}${gaps.length > 5 ? `；另有 ${gaps.length - 5} 项` : ""}。${alternative}`);
	}
	assertReady(session, version) {
		this.lifetime.signal.throwIfAborted();
		if (this.ctx.sessions.get(session.id) !== session) throw new Error("目标会话已关闭或替换，已停止回退并保留恢复日志。");
		const failed = this.durabilityFailures.get(String(session.id));
		if (failed !== void 0) throw new Error(`检查点持久化失败，已禁止回退以免丢失恢复依据：${failed}`);
		const refusal = rollbackRefusal(this.foldFor(session).inProgressTurn());
		if (refusal !== null) throw new Error(refusal);
		if (version !== void 0 && this.versionOf(session) !== version) throw new Error("会话在预览或回退期间发生变化，请重新预览；未完成恢复请使用 /rollback retry 或 /rollback abort。");
	}
	rescueList(session) {
		return loadRescues(String(session.id)).map((point) => ({
			id: point.id,
			fromTurn: point.fromTurn,
			committedAt: point.committedAt,
			files: point.files.map((file) => file.path)
		}));
	}
	async doctor(session) {
		return this.diagnose(session);
	}
	/** Read-only, content-free diagnostics. Presence is not proof of backend semantics. */
	async diagnose(session) {
		const id = String(session.id);
		let observationState = "settled";
		try {
			await this.observed(id);
			await this.rescan.settled(id);
		} catch {
			observationState = "failed";
		}
		let liveSession = "unknown";
		try {
			liveSession = this.ctx.sessions.get(session.id) === session;
		} catch {}
		let journal = "none";
		try {
			journal = loadTransaction(id)?.phase ?? "none";
		} catch {
			journal = "unreadable";
		}
		let checkpoints = null;
		let openTurn = "unknown";
		try {
			const fold = this.foldFor(session);
			checkpoints = fold.snapshots().map((cp) => cp.turn);
			openTurn = fold.inProgressTurn();
		} catch {}
		let recoveryGaps = null;
		try {
			recoveryGaps = this.recoveryGaps(session);
		} catch {}
		let rescuePoints = "unknown";
		try {
			rescuePoints = loadRescues(id).length;
		} catch {}
		let policyMode = "unknown";
		try {
			policyMode = this.ctx.sandboxPolicy.resolve({ session }).mode;
		} catch {}
		const capabilities = {};
		for (const method of [
			"resolve",
			"stat",
			"readText",
			"writeText",
			"processPathFromHostPath"
		]) try {
			capabilities[method] = typeof this.ctx.fs[method] === "function";
		} catch {
			capabilities[method] = "unknown";
		}
		let pressurePricing = "unknown";
		try {
			pressurePricing = typeof (this.ctx.get?.("tokenMeter"))?.measure === "function" ? "available" : "unavailable";
		} catch {}
		return {
			sessionId: id,
			liveSession,
			observationState,
			disposed: this.lifetime.signal.aborted,
			active: this.active.has(id),
			journal,
			checkpointState: this.durabilityFailures.has(id) || observationState === "failed" || recoveryGaps === null ? "failed" : checkpoints === null ? "unknown" : recoveryGaps.length > 0 ? "partial" : "observed",
			checkpoints,
			openTurn,
			policyMode,
			fsMethods: capabilities,
			recoveryGaps,
			rescuePoints,
			conditionalDelete: "unsupported",
			pressurePricing,
			capabilityEvidence: "method-presence-only; backend guards and local mapping are not probed",
			coverage: "observed registered paths only; bounded post-dispatch scans; known write/edit tool names; agentless or unregistered workspace changes are not attributed",
			durability: process.platform === "win32" ? "process-crash recovery only; no power-loss guarantee" : "file/directory sync; no multi-file atomicity",
			recovery: journal === "none" ? "none pending" : "use /rollback retry or /rollback abort; unreadable journals require inspection"
		};
	}
	pending(sessionId) {
		return this.active.has(sessionId) || loadTransaction(sessionId) !== null;
	}
	constructor(ctx) {
		this.ctx = ctx;
		ctx.effect(() => () => this.lifetime.abort(/* @__PURE__ */ new Error("插件已卸载，回退已取消；恢复日志将保留。")));
		ctx.on("session/disposed", (session) => this.sessionLifetimes.get(session)?.abort(/* @__PURE__ */ new Error("目标会话已关闭，恢复日志将保留。")));
		this.rescan = new BoundaryRescan({
			hostPathOf: async (sessionId, path) => {
				const session = this.ctx.sessions.get(sessionId);
				if (session === void 0) return void 0;
				const policy = this.ctx.sandboxPolicy.resolve({ session });
				const target = await this.ctx.fs.resolve(path, { cwd: policy.workspaceRoot });
				const hostPath = this.ctx.fs.processPath(target);
				if (typeof this.ctx.fs.processPathFromHostPath !== "function" || this.ctx.fs.processPathFromHostPath(hostPath) !== hostPath) return void 0;
				return hostPath;
			},
			watchedPaths: (sessionId) => watchablePaths(sessionId, this.deadTurns.get(sessionId), (message) => diagnose(this.ctx, "warn", message)),
			knownContent: (sessionId) => loadWatched(sessionId, this.deadTurns.get(sessionId)),
			record: (sessionId, turn, mutation) => {
				const session = this.ctx.sessions.get(sessionId);
				if (session === void 0) return;
				if (!this.foldFor(session).mutationInto(turn, mutation)) throw new Error(`turn ${turn} left the retained window before its boundary scan finished; ${mutation.path} could not be recorded safely`);
				this.persist({
					sessionId,
					turn,
					path: mutation.path,
					operation: mutation.operation,
					before: mutation.before,
					after: mutation.after
				});
				this.toolVersions.get(sessionId)?.delete(mutation.path);
			},
			saveBaseline: saveRollbackBaseline,
			warn: (message) => diagnose(this.ctx, "warn", message)
		});
		ctx.on("session/event", (_session, event) => {
			try {
				const session = _session;
				const fold = this.foldFor(session);
				switch (event.type) {
					case "turn/start":
						fold.fold({
							kind: "turn-start",
							turn: event.data.turn,
							seq: event.seq
						});
						break;
					case "turn/end":
						fold.fold({
							kind: "turn-end",
							turn: event.data.turn,
							seq: event.seq
						});
						break;
					case "user/message":
					case "assistant/message":
					case "tool/result": if (event.surfaceOp === "append") fold.fold({
						kind: "surface",
						seq: event.seq
					});
				}
			} catch (error) {
				diagnose(this.ctx, "warn", "[dsh-rollback] session/event observer failed; the host keeps working:", error);
			}
		});
		ctx.on("agent/pre-step", async (payload, next) => {
			await this.observed(String(payload.agent.id));
			try {
				if (this.pending(String(payload.agent.id))) {
					diagnose(this.ctx, "warn", "[dsh-rollback] pending rollback blocks model execution; use /rollback retry or /rollback abort");
					return { kind: "reject" };
				}
			} catch (error) {
				diagnose(this.ctx, "warn", "[dsh-rollback] unreadable recovery journal blocks model execution", error);
				return { kind: "reject" };
			}
			return next();
		});
		ctx.on("tools/pre-execute", async (exec, next) => {
			if (exec.agent !== void 0) await this.observed(String(exec.agent.id));
			try {
				if (exec.agent !== void 0 && this.pending(String(exec.agent.id))) return {
					kind: "deny",
					reason: "回退恢复尚未完成，工具执行已阻止；请使用 /rollback retry 或 /rollback abort。"
				};
			} catch (error) {
				return {
					kind: "deny",
					reason: `恢复日志不可读，工具执行已阻止：${String(error)}`
				};
			}
			if (![
				"str_replace_editor",
				"write",
				"edit"
			].includes(exec.name ?? "")) return next();
			try {
				await this.captureBefore(exec);
			} catch (error) {
				if (exec.agent !== void 0) this.durabilityFailures.set(String(exec.agent.id), String(error));
				diagnose(this.ctx, "warn", "[dsh-rollback] tools/pre-execute observer failed; the host keeps working:", error);
			}
			return next();
		});
		ctx.on("tools/execute", async (exec, next) => {
			if (exec.agent !== void 0) await this.observed(String(exec.agent.id));
			if (exec.agent !== void 0 && this.pending(String(exec.agent.id))) throw new Error("回退恢复尚未完成，工具执行已阻止；请使用 /rollback retry 或 /rollback abort。");
			const dispatchSession = exec.agent === void 0 ? void 0 : sessionOf(this.ctx, exec);
			const dispatchTurn = dispatchSession === void 0 ? null : this.foldFor(dispatchSession).inProgressTurn();
			const observesChanges = !isReadOnlyFileDispatch(exec.name, exec.arguments);
			let dispatchSnapshot;
			if (dispatchSession !== void 0 && dispatchTurn !== null && observesChanges) try {
				dispatchSnapshot = await this.rescan.captureDispatch(String(dispatchSession.id));
			} catch (error) {
				this.durabilityFailures.set(String(dispatchSession.id), String(error));
				diagnose(this.ctx, "warn", "[dsh-rollback] pre-dispatch observation failed; rollback disabled:", error);
			}
			this.pendingBefore.delete(exec.callId ?? "");
			try {
				await this.captureBefore(exec);
			} catch (error) {
				if (exec.agent !== void 0) this.durabilityFailures.set(String(exec.agent.id), String(error));
				diagnose(this.ctx, "warn", "[dsh-rollback] tools/execute capture failed; rollback disabled:", error);
			}
			const directFile = isDirectFileDispatch(exec.name);
			const callId = exec.callId ?? "";
			this.directEffects.delete(callId);
			if (directFile && observesChanges && dispatchSession !== void 0) this.directCalls.set(callId, {
				session: dispatchSession,
				turn: dispatchTurn,
				gapped: false
			});
			let failed = true;
			let targetMismatch = false;
			try {
				const result = await next();
				failed = result.isError === true;
				const before = this.pendingBefore.get(callId);
				const reported = fsMutationFrom(exec.name ?? "", result.value);
				if (before !== void 0 && reported !== null && reported.path !== before.path) {
					targetMismatch = true;
					const call = this.directCalls.get(callId);
					if (call !== void 0) call.gapped = true;
					this.recordTargetGap(call ?? before, callId, exec.name ?? "", before.path, reported.path, "dispatch");
				}
				return result;
			} finally {
				if (directFile && !targetMismatch && observesChanges && dispatchSession !== void 0 && dispatchTurn !== null) try {
					const before = this.pendingBefore.get(callId);
					if (before === void 0) throw new Error("文件工具派发缺少可信目标前镜像。");
					const after = await this.readState(dispatchSession, before.path);
					const mutation = {
						path: before.path,
						before: before.before,
						after,
						operation: before.kind === "created" ? "create" : after === null ? "remove" : "update"
					};
					if (failed) {
						if (after !== before.before) this.recordDirectEffect(dispatchSession, dispatchTurn, mutation, callId);
					} else this.directEffects.set(callId, {
						session: dispatchSession,
						turn: dispatchTurn,
						mutation
					});
				} catch (error) {
					this.durabilityFailures.set(String(dispatchSession.id), String(error));
					diagnose(this.ctx, "warn", "[dsh-rollback] direct target observation failed; rollback disabled:", error);
				}
				else if (!directFile && dispatchSession !== void 0 && dispatchSnapshot !== void 0 && observesChanges) await this.queuePostDispatchScan(dispatchSession, dispatchTurn, dispatchSnapshot);
			}
		});
		ctx.on("tools/result", (exec, result) => {
			try {
				const callId = exec.callId ?? "";
				const pending = this.pendingBefore.get(callId);
				this.pendingBefore.delete(callId);
				const effect = this.directEffects.get(callId);
				this.directEffects.delete(callId);
				const call = this.directCalls.get(callId);
				this.directCalls.delete(callId);
				if (call?.gapped) return;
				const reported = fsMutationFrom(exec.name ?? "", result.value);
				if (pending !== void 0 && reported !== null && reported.path !== pending.path) {
					this.recordTargetGap(call ?? pending, callId, exec.name ?? "", pending.path, reported.path, "result");
					return;
				}
				if (result.isError) {
					if (effect !== void 0 && effect.mutation.after !== effect.mutation.before) this.recordDirectEffect(effect.session, effect.turn, effect.mutation, callId);
					return;
				}
				const sessionObj = sessionOf(this.ctx, exec);
				if (effect !== void 0 && sessionObj !== effect.session) throw new Error("文件工具结果到达时会话已关闭或替换。");
				if (sessionObj === void 0) return;
				const args = typeof exec.arguments === "string" ? JSON.parse(exec.arguments) : exec.arguments ?? {};
				if ((exec.name === "write" || exec.name === "edit" || exec.name === "str_replace_editor" && [
					"create",
					"str_replace",
					"insert"
				].includes(String(args.command))) && pending === void 0) throw new Error("成功文件工具缺少可信前镜像；不采用工具自报空内容作为恢复依据。");
				if (reported === null && effect !== void 0) {
					const { mutation, turn, session } = effect;
					if (mutation.before === mutation.after) {
						if (callId !== "" && mutation.before !== null) this.persist({
							sessionId: String(session.id),
							turn,
							path: mutation.path,
							operation: "update",
							before: mutation.before,
							after: mutation.after,
							unchanged: true,
							callId
						});
					} else this.recordDirectEffect(session, turn, mutation, callId);
					return;
				}
				const operation = reported !== null && reported.operation === "remove" ? "remove" : pending?.kind === "created" ? "create" : reported?.operation ?? "update";
				const mutation = reported !== null ? {
					...reported,
					before: pending?.before ?? (pending?.kind === "created" ? null : reported.before),
					operation
				} : pending === void 0 ? null : {
					path: pending.path,
					operation,
					before: pending.before,
					after: ""
				};
				if (mutation === null) return;
				if (reported !== null && mutation.operation === "update" && mutation.before === mutation.after) {
					const turn = effect?.turn ?? this.foldFor(sessionObj).inProgressTurn();
					if (turn !== null && callId !== "") this.persist({
						sessionId: String(sessionObj.id),
						turn,
						path: mutation.path,
						operation: "update",
						before: mutation.before,
						after: mutation.after,
						unchanged: true,
						callId
					});
					return;
				}
				const fold = this.foldFor(sessionObj);
				const sessionId = typeof sessionObj.id === "string" ? sessionObj.id : "";
				const turn = effect?.turn ?? fold.inProgressTurn();
				if (reported === null && turn !== null && sessionId !== "") {
					const task = (this.observations.get(sessionId) ?? Promise.resolve()).then(async () => {
						const content = await this.readState(sessionObj, mutation.path);
						if (content === null) throw new Error(`编辑器成功后目标缺失，无法确认后态：${mutation.path}`);
						if (mutation.operation === "update" && content === mutation.before) {
							if (callId !== "") this.persist({
								sessionId,
								turn,
								path: mutation.path,
								operation: "update",
								before: content,
								after: content,
								unchanged: true,
								callId
							});
							return;
						}
						const confirmed = {
							...mutation,
							after: content
						};
						if (!fold.mutationInto(turn, confirmed)) throw new Error("编辑器后态确认时原轮次已离开保留窗口。");
						this.persist({
							sessionId,
							turn,
							path: mutation.path,
							operation: mutation.operation,
							before: mutation.before,
							after: content,
							...callId !== "" ? { callId } : {}
						});
						this.toolVersions.get(sessionId)?.delete(mutation.path);
						this.rescan.observe(sessionId, mutation.path, content, turn);
					}).catch((error) => {
						this.durabilityFailures.set(sessionId, String(error));
						diagnose(this.ctx, "warn", "[dsh-rollback] post-tool observation failed; rollback disabled", error);
					}).finally(() => {
						if (this.observations.get(sessionId) === task) this.observations.delete(sessionId);
					});
					this.observations.set(sessionId, task);
					return;
				}
				if (turn !== null && !fold.mutationInto(turn, mutation)) throw new Error("文件工具结果到达时原轮次已离开保留窗口。");
				if (sessionId !== "") {
					const reportedVersion = result.value?.version;
					const versions = this.toolVersions.get(sessionId) ?? /* @__PURE__ */ new Map();
					if (typeof reportedVersion === "string") versions.set(mutation.path, reportedVersion);
					else versions.delete(mutation.path);
					this.toolVersions.set(sessionId, versions);
					this.rescan.observe(sessionId, mutation.path, reported === null ? null : reported.after, turn);
				}
				if (turn !== null && sessionId !== "") this.persist({
					sessionId,
					turn,
					path: mutation.path,
					operation: mutation.operation,
					before: mutation.before,
					...reported === null ? {} : { after: reported.after },
					...callId !== "" ? { callId } : {}
				});
			} catch (error) {
				if (exec.agent !== void 0) this.durabilityFailures.set(String(exec.agent.id), String(error));
				diagnose(this.ctx, "warn", "[dsh-rollback] tools/result observer failed; the host keeps working:", error);
			}
		});
		ctx.on("session/created", (session) => {
			try {
				this.seedFromLog(session);
			} catch (error) {
				this.durabilityFailures.set(String(session.id), String(error));
				diagnose(this.ctx, "warn", "[dsh-rollback] session/created observer failed; the host keeps working:", error);
			}
		});
		for (const session of this.ctx.sessions.list()) try {
			this.seedFromLog(session);
		} catch (error) {
			this.durabilityFailures.set(String(session.id), String(error));
			diagnose(this.ctx, "warn", "[dsh-rollback] replay failed; rollback disabled for this session", error);
		}
	}
	/**
	* Rebuild one session's fold from its stored log (resume/restart support).
	*
	* Turn boundaries and surface positions replay exactly. File preimages and
	* final postimages come from durable Host checkpoints. Legacy missing
	* postimages cannot prove net zero; logs without checkpoints cannot prove a
	* restore basis and remain explicit unknown-basis refusals.
	*/
	seedFromLog(session) {
		if (this.folds.has(session)) return;
		const fold = this.foldFor(session);
		const replaced = replacedSurfaceRanges(eventsOf(session));
		const sessionKey = typeof session.id === "string" ? session.id : "";
		if (sessionKey !== "") this.deadTurns.set(sessionKey, deadTurnsOf(eventsOf(session)));
		this.recoveryGaps(session);
		if (sessionKey !== "") this.rescan.prime(sessionKey);
		const durable = loadCheckpoints(String(session.id), this.deadTurns.get(sessionKey), (message) => diagnose(this.ctx, "warn", message));
		const coverage = loadCallCoverage(String(session.id));
		const calls = /* @__PURE__ */ new Map();
		const replayEvents = eventsOf(session).filter((event) => !isReplacedSeq(event.seq, replaced) && !this.deadTurns.get(sessionKey)?.has(event.data?.turn));
		const legacyPath = (call) => {
			try {
				const args = JSON.parse(call.argsRaw);
				if (call.name === "str_replace_editor" && ![
					"create",
					"str_replace",
					"insert"
				].includes(String(args.command))) return void 0;
				const path = call.name === "str_replace_editor" ? args.path : args.file_path;
				return typeof path === "string" && path !== "" ? path : void 0;
			} catch {
				return;
			}
		};
		const ambiguousLegacyTurns = new Set(replayEvents.filter((event) => event.type === "tool/call" && !isDirectFileDispatch(event.data.name) && !isReadOnlyFileDispatch(event.data.name, event.data.arguments)).map((event) => event.data.turn));
		const legacyDemand = /* @__PURE__ */ new Map();
		const historicalCalls = /* @__PURE__ */ new Map();
		for (const event of replayEvents) {
			if (event.type === "tool/call") historicalCalls.set(event.data.callId, {
				name: event.data.name,
				argsRaw: event.data.arguments
			});
			if (event.type !== "tool/result" || event.data.error !== void 0) continue;
			const callId = event.data.message?.source?.callId ?? "";
			const call = historicalCalls.get(callId);
			if (call === void 0 || !isDirectFileDispatch(call.name) || isReadOnlyFileDispatch(call.name, call.argsRaw) || coverage.get(event.data.turn)?.calls.has(callId)) continue;
			const path = legacyPath(call);
			if (path === void 0) continue;
			const demand = legacyDemand.get(event.data.turn) ?? /* @__PURE__ */ new Map();
			demand.set(path, (demand.get(path) ?? 0) + 1);
			legacyDemand.set(event.data.turn, demand);
		}
		const replayResultIds = new Set(replayEvents.filter((event) => event.type === "tool/result").map((event) => event.data.message?.source?.callId ?? "").filter((callId) => callId !== ""));
		const recordReplayMutation = (turn, mutation) => {
			if (!fold.mutationInto(turn, mutation)) throw new Error(`历史文件证据无法归入保留轮次：${turn}`);
		};
		const merged = /* @__PURE__ */ new Set();
		const mergeDurable = (turn) => {
			if (merged.has(turn)) return;
			for (const [path, record] of durable.get(turn) ?? []) recordReplayMutation(turn, {
				path,
				...record,
				after: record.after ?? null,
				...record.after === void 0 ? { afterKnown: false } : {}
			});
			merged.add(turn);
		};
		for (const event of eventsOf(session)) {
			if (isReplacedSeq(event.seq, replaced)) continue;
			if (sessionKey !== "" && this.deadTurns.get(sessionKey)?.has(event.data?.turn)) continue;
			switch (event.type) {
				case "tool/call":
					calls.set(event.data.callId, {
						name: event.data.name,
						argsRaw: event.data.arguments
					});
					if (isDirectFileDispatch(event.data.name) && !isReadOnlyFileDispatch(event.data.name, event.data.arguments) && !replayResultIds.has(event.data.callId) && !coverage.get(event.data.turn)?.calls.has(event.data.callId)) recordReplayMutation(event.data.turn, {
						path: `unknown:${event.data.name}:${event.seq}`,
						operation: "update",
						before: null,
						after: ""
					});
					break;
				case "tool/result": {
					if (event.surfaceOp === "append") fold.fold({
						kind: "surface",
						seq: event.seq
					});
					const callId = event.data.message?.source?.callId ?? "";
					const call = calls.get(callId);
					if (coverage.get(event.data.turn)?.calls.has(callId)) break;
					if (call === void 0 || ![
						"write",
						"edit",
						"str_replace_editor"
					].includes(call.name)) break;
					if (isReadOnlyFileDispatch(call.name, call.argsRaw)) break;
					if (event.data.error !== void 0) break;
					const path = legacyPath(call);
					const legacyCount = path === void 0 ? 0 : coverage.get(event.data.turn)?.paths.get(path)?.legacyCount ?? 0;
					const required = path === void 0 ? 0 : legacyDemand.get(event.data.turn)?.get(path) ?? 0;
					if (ambiguousLegacyTurns.has(event.data.turn) || path === void 0 || !durable.get(event.data.turn)?.has(path) || required === 0 || legacyCount < required) recordReplayMutation(event.data.turn, {
						path: `unknown:${call.name}:${event.seq}`,
						operation: "update",
						before: null,
						after: ""
					});
					break;
				}
				case "user/message":
				case "assistant/message":
					if (event.surfaceOp === "append") fold.fold({
						kind: "surface",
						seq: event.seq
					});
					break;
				case "turn/start": {
					const previousTurn = fold.inProgressTurn();
					if (previousTurn !== null) mergeDurable(previousTurn);
					fold.fold({
						kind: "turn-start",
						turn: event.data.turn,
						seq: event.seq
					});
					break;
				}
				case "turn/end":
					mergeDurable(event.data.turn);
					fold.fold({
						kind: "turn-end",
						turn: event.data.turn,
						seq: event.seq
					});
			}
		}
		const tailTurn = fold.inProgressTurn();
		if (tailTurn !== null) mergeDurable(tailTurn);
	}
	/** The per-session fold, created on first observation. */
	foldFor(session) {
		let fold = this.folds.get(session);
		if (fold === void 0) {
			fold = new SessionFold(10);
			this.folds.set(session, fold);
		}
		return fold;
	}
	/**
	* Read the `str_replace_editor` target before its `create`/`str_replace`/
	* `insert` command mutates it, so the checkpoint can restore the pre-turn
	* content even though the tool's own result value is only a rendered string.
	*/
	async captureBefore(exec) {
		const args = typeof exec.arguments === "string" ? JSON.parse(exec.arguments) : exec.arguments ?? {};
		const name = exec.name ?? "";
		if (name === "str_replace_editor") {
			if (args.command !== "create" && args.command !== "str_replace" && args.command !== "insert") return;
		} else if (name !== "write" && name !== "edit") return;
		const path = name === "str_replace_editor" ? args.path : args.file_path;
		if (typeof path !== "string" || path === "") return;
		const session = sessionOf(this.ctx, exec);
		if (session === void 0) return;
		const workingDirectory = this.ctx.get?.("workingDirectory");
		const cwd = workingDirectory !== void 0 && exec.agent !== void 0 ? await workingDirectory.ensure(exec.agent, exec.signal) : this.ctx.sandboxPolicy.resolve({ session }).workspaceRoot;
		const target = await this.ctx.fs.resolve(path, {
			cwd,
			signal: exec.signal
		});
		const targetPath = this.ctx.fs.processPath(target);
		const turn = this.foldFor(session).inProgressTurn();
		const info = await this.ctx.fs.stat(target);
		if (info === void 0) {
			this.pendingBefore.set(exec.callId ?? "", {
				path: targetPath,
				kind: "created",
				before: null,
				session,
				turn
			});
			return;
		}
		if (info.type !== "file") throw new Error("目标不是普通文件；未捕获恢复依据。");
		const before = await this.ctx.fs.readText(target);
		const confirmed = await this.ctx.fs.stat(target);
		if (confirmed === void 0 || confirmed.version !== info.version) throw new Error("捕获期间目标已变化；未捕获恢复依据。");
		this.pendingBefore.set(exec.callId ?? "", {
			path: targetPath,
			kind: "updated",
			before,
			session,
			turn
		});
	}
	/**
	* Compute a read-only rollback plan (does not mutate anything).
	*
	* Waits for in-flight dispatch observation and scans to settle, so a preview
	* includes the completed tool dispatch effects even when turn/end arrives first.
	* @param session - the session to plan against.
	* @param fromTurn - restore the state before this turn.
	* @returns the plan.
	*/
	async preview(session, fromTurn) {
		this.assertReady(session);
		if (loadTransaction(String(session.id)) !== null) throw new Error("存在未完成恢复，请使用 /rollback retry 或 /rollback abort。");
		const version = this.versionOf(session);
		const fold = this.foldFor(session);
		const sessionId = typeof session.id === "string" ? session.id : "";
		if (sessionId !== "") {
			await this.observed(sessionId);
			await this.rescan.settled(sessionId);
		}
		this.assertReady(session, version);
		this.assertGapFree(session, fromTurn);
		const outOfRange = windowRefusal(fromTurn, fold.snapshots().map((checkpoint) => checkpoint.turn));
		if (outOfRange !== null) throw new Error(outOfRange);
		const alreadyGone = rolledBackAlready(viewOf(session), fromTurn);
		if (alreadyGone !== null) throw new Error(alreadyGone);
		const plan = planRollback(fold.snapshots(), fromTurn, fold.surfaceTail());
		const expected = /* @__PURE__ */ new Map();
		for (const checkpoint of fold.snapshots().slice().sort((a, b) => a.turn - b.turn)) for (const change of Object.values(checkpoint.changes)) expected.set(change.path, change.after);
		const policy = this.ctx.sandboxPolicy.resolve({ session });
		for (let index = 0; index < plan.restored.length; index += 1) {
			const file = plan.restored[index];
			const rawInfo = await this.ctx.fs.lstat(file.path, { cwd: policy.workspaceRoot });
			if (rawInfo !== void 0 && rawInfo.type !== "file") throw new Error(`目标不是普通文件：${file.path}`);
			const target = await this.ctx.fs.resolve(file.path, { cwd: policy.workspaceRoot });
			const info = await this.ctx.fs.stat(target);
			if (info !== void 0 && info.type !== "file") throw new Error(`目标不是普通文件：${file.path}`);
			const content = info === void 0 ? null : await this.ctx.fs.readText(target);
			const confirmed = await this.ctx.fs.stat(target);
			if (info === void 0 !== (confirmed === void 0) || info?.version !== confirmed?.version) throw new Error(`预览期间目标发生变化，请重试：${file.path}`);
			const lastVersion = this.toolVersions.get(sessionId)?.get(file.path);
			if (expected.has(file.path) && content !== expected.get(file.path) || lastVersion !== void 0 && info?.version !== lastVersion) plan.restored[index] = {
				...file,
				conflict: true
			};
		}
		this.assertReady(session, version);
		this.assertGapFree(session, fromTurn);
		const shadowed = shadowedSurfaceFrom(viewOf(session), fromTurn);
		return {
			...plan,
			version,
			truncation: shadowed.length > 0 ? {
				start: shadowed[0],
				end: shadowed[shadowed.length - 1]
			} : null
		};
	}
	/**
	* Execute a rollback: restore/delete affected files, then truncate the
	* conversation surface in place.
	*
	* @throws when any turn is still open (a mid-run rollback is unsafe).
	*/
	async execute(session, fromTurn, signal, expectedVersion) {
		signal = this.operationSignal(session, signal);
		signal.throwIfAborted();
		const id = String(session.id);
		if (this.active.has(id)) throw new Error("本会话已有回退正在执行。");
		this.active.add(id);
		try {
			if (loadTransaction(id) !== null) throw new Error("存在未完成恢复，请使用 /rollback retry 或 /rollback abort。");
			this.assertReady(session, expectedVersion);
			const version = this.versionOf(session);
			await this.rescan.settled(id);
			this.assertReady(session, version);
			const plan = await this.preview(session, fromTurn);
			this.assertReady(session, version);
			if (plan.skipped.length > 0) throw new Error(`恢复依据不完整，未改动文件或对话：${plan.skipped.map((f) => f.path).join("；")}`);
			if (typeof this.ctx.sessions.flush !== "function" || !await this.ctx.sessions.flush(session)) throw new Error("宿主没有可等待的会话持久化参与者，已禁止执行回退。");
			const files = [];
			for (const file of plan.restored) {
				signal?.throwIfAborted();
				this.assertReady(session, version);
				const after = file.action === "delete" ? null : file.content ?? "";
				const before = await this.readState(session, file.path);
				if (after === null || before === null) await this.authorizeDelete(session, file.path);
				files.push({
					path: file.path,
					before,
					after,
					action: file.action
				});
			}
			signal?.throwIfAborted();
			this.assertReady(session, version);
			this.assertGapFree(session, fromTurn);
			const transactionId = markerMessageId();
			const transaction = {
				format: 1,
				id: transactionId,
				sessionId: id,
				fromTurn,
				version,
				phase: "restoring",
				marker: planTruncationMarker(viewOf(session), {
					fromTurn,
					messageId: transactionId
				}),
				files
			};
			saveTransaction(transaction);
			return await this.finishTransaction(session, transaction, false, signal);
		} finally {
			this.active.delete(id);
		}
	}
	/** Recovery does not rely on a target still being offered in the checkpoint window. */
	async recover(session, abort, signal) {
		signal = this.operationSignal(session, signal);
		signal.throwIfAborted();
		const id = String(session.id);
		if (this.active.has(id)) throw new Error("本会话已有回退正在执行。");
		this.active.add(id);
		try {
			const transaction = loadTransaction(id);
			if (transaction === null) throw new Error("本会话没有待恢复的回退事务。");
			const open = rollbackRefusal(this.foldFor(session).inProgressTurn());
			if (open !== null) throw new Error(open);
			await this.observed(id);
			return await this.finishTransaction(session, transaction, abort || transaction.phase === "aborting", signal);
		} finally {
			this.active.delete(id);
		}
	}
	/** Direct dispatch evidence also covers non-canonical editor and error results. */
	recordDirectEffect(session, turn, mutation, callId = "") {
		const sessionId = String(session.id);
		if (this.ctx.sessions.get(session.id) !== session) throw new Error("文件工具后态确认时会话已关闭或替换。");
		if (!this.foldFor(session).mutationInto(turn, mutation)) throw new Error("文件工具后态确认时原轮次已离开保留窗口。");
		this.persist({
			sessionId,
			turn,
			...mutation,
			...callId !== "" ? { callId } : {}
		});
		this.toolVersions.get(sessionId)?.delete(mutation.path);
		if (mutation.after === null) this.rescan.resetAfterRollback(sessionId, [{
			path: mutation.path,
			content: null
		}]);
		else this.rescan.observe(sessionId, mutation.path, mutation.after, turn);
	}
	async readState(session, path) {
		const policy = this.ctx.sandboxPolicy.resolve({ session });
		const rawInfo = await this.ctx.fs.lstat(path, { cwd: policy.workspaceRoot });
		if (rawInfo !== void 0 && rawInfo.type !== "file") throw new Error(`不是普通文件，拒绝恢复：${path}`);
		const target = await this.ctx.fs.resolve(path, { cwd: policy.workspaceRoot });
		const stat = await this.ctx.fs.stat(target);
		if (stat === void 0) return null;
		if (stat.type !== "file") throw new Error(`不是普通文件，拒绝恢复：${path}`);
		if (stat.size !== void 0 && stat.size > 8388608) throw new Error(`文件超过恢复上限：${path}`);
		const content = await this.ctx.fs.readText(target);
		const confirmed = await this.ctx.fs.stat(target);
		if (confirmed === void 0 || confirmed.version !== stat.version) throw new Error(`读取期间文件已变化，拒绝恢复：${path}`);
		return content;
	}
	/** User-authorized local deletion; not a conditional-delete primitive. */
	async authorizeDelete(session, path) {
		return authorizeLocalDelete(this.ctx, session, path);
	}
	async applyState(session, path, content, signal, expectedContent) {
		signal?.throwIfAborted();
		const policy = this.ctx.sandboxPolicy.resolve({ session });
		const rawInfo = await this.ctx.fs.lstat(path, { cwd: policy.workspaceRoot }, signal);
		if (rawInfo !== void 0 && rawInfo.type !== "file") throw new Error(`目标不是普通文件，拒绝操作：${path}`);
		const target = await this.ctx.fs.resolve(path, { cwd: policy.workspaceRoot });
		const actor = { agent: { id: session.id } };
		const stat = await this.ctx.fs.stat(target);
		if (stat !== void 0 && stat.type !== "file") throw new Error(`目标不是普通文件，拒绝操作：${path}`);
		signal?.throwIfAborted();
		if (this.ctx.sessions.get(session.id) !== session) throw new Error("目标会话已关闭或替换，恢复日志已保留。");
		if (content === null) {
			await deleteLocalFile(this.ctx, session, path, signal);
			signal?.throwIfAborted();
			this.ctx.emit("fs/observed", target, { kind: "absent" }, actor);
		} else {
			const expected = stat === void 0 ? { kind: "createIfAbsent" } : {
				kind: "replaceIfVersion",
				version: stat.version
			};
			const outcome = await this.ctx.fs.writeText(target, content, expected, signal, policy);
			signal?.throwIfAborted();
			this.ctx.emit("fs/observed", target, {
				kind: "present",
				version: outcome.version
			}, actor);
		}
	}
	appendPricedMarker(session, marker) {
		let price = null;
		try {
			const meter = this.ctx.get?.("tokenMeter");
			if (meter !== void 0 && typeof meter.measure === "function") price = priceRollbackPrune(marker, meter.measure(session).nodes);
		} catch (error) {
			diagnose(this.ctx, "warn", "[dsh-rollback] optional context pressure pricing unavailable:", error);
		}
		if (price !== null) session.append("compaction/prune", price);
		appendRollbackMarker(session, marker);
	}
	async finishTransaction(session, transaction, abort, signal) {
		const id = String(session.id);
		if (this.ctx.sessions.get(session.id) !== session) throw new Error("目标会话已关闭或替换，恢复日志已保留。");
		const marker = transaction.marker;
		const already = () => marker !== null && eventsOf(session).some((event) => event.type === "user/message" && event.data?.id === marker.data.id);
		if (abort && (already() || transaction.phase === "committed")) throw new Error("对话标记已经写入，不能取消；请 /rollback retry 完成持久化。");
		if (!abort && transaction.phase !== "committed" && !already()) this.assertGapFree(session, transaction.fromTurn, true);
		if (transaction.phase !== "committed" && !already() && !abort && !transactionFresh(session, transaction.version, transaction.phase === "marker" && marker !== null ? marker : void 0)) throw new Error("会话已发生变化，拒绝陈旧截断；请 /rollback abort 补偿文件后重新预览。");
		if (abort) {
			transaction.phase = "aborting";
			saveTransaction(transaction);
		}
		const rescue = {
			format: 1,
			id: transaction.id,
			sessionId: id,
			fromTurn: transaction.fromTurn,
			versionBefore: transaction.version,
			markerId: marker?.data.id ?? null,
			committedAt: rescueCommittedAt(transaction.id),
			files: transaction.files
		};
		if (transaction.phase !== "committed") validateRescuePoint(rescue);
		const reportFile = (file, desired) => {
			const action = !abort && file.action !== void 0 ? file.action : desired === null ? "delete" : file.before === null ? "recover" : "restore";
			return {
				path: file.path,
				action,
				content: desired,
				kind: action === "delete" ? "created" : action === "recover" ? "removed" : "updated"
			};
		};
		const restored = transaction.phase === "committed" ? transaction.files.map((file) => reportFile(file, file.after)) : [];
		for (const file of transaction.phase === "committed" ? [] : transaction.files) {
			signal?.throwIfAborted();
			const desired = abort ? file.before : file.after;
			const current = await this.readState(session, file.path);
			signal?.throwIfAborted();
			if (this.ctx.sessions.get(session.id) !== session) throw new Error("目标会话已关闭或替换，恢复日志已保留。");
			if (!abort && !already()) this.assertGapFree(session, transaction.fromTurn, true);
			if (current !== desired) await this.applyState(session, file.path, desired, signal, current);
			this.rescan.resetAfterRollback(id, [{
				path: file.path,
				content: desired
			}]);
			this.toolVersions.get(id)?.delete(file.path);
			restored.push(reportFile(file, desired));
		}
		if (abort) {
			try {
				discardRescue(rescue);
			} catch (error) {
				throw new Error(`取消回退的救援点清理失败，恢复日志将保留：${error instanceof Error ? error.message : String(error)}`);
			}
			clearTransaction(id);
			return {
				fromTurn: transaction.fromTurn,
				executed: true,
				truncated: false,
				restored,
				skipped: [],
				summary: "已取消回退并补偿文件；对话未截断。"
			};
		}
		signal?.throwIfAborted();
		if (transaction.phase !== "committed" && !already()) {
			this.assertReady(session);
			this.assertGapFree(session, transaction.fromTurn, true);
			if (!transactionFresh(session, transaction.version, transaction.phase === "marker" && marker !== null ? marker : void 0)) throw new Error("会话已发生变化，拒绝陈旧截断；恢复日志已保留。");
			transaction.phase = "marker";
			saveTransaction(transaction);
			if (marker !== null) this.appendPricedMarker(session, marker);
		}
		if (typeof this.ctx.sessions.flush !== "function" || !await this.ctx.sessions.flush(session)) throw new Error("标记未获持久化确认，恢复日志已保留；请 /rollback retry。");
		this.assertReady(session);
		signal?.throwIfAborted();
		try {
			saveRescue(rescue);
		} catch (error) {
			throw new Error(`文件与对话回退尚未完成提交，文件救援点未持久化；请 /rollback retry：${error instanceof Error ? error.message : String(error)}`);
		}
		transaction.phase = "committed";
		saveTransaction(transaction);
		const fold = this.foldFor(session);
		fold.dropFromExcept(transaction.fromTurn, /* @__PURE__ */ new Set());
		this.deadTurns.set(id, deadTurnsOf(eventsOf(session)));
		if (marker !== null) {
			const event = eventsOf(session).find((event) => event.type === "user/message" && event.data?.id === marker.data.id);
			if (event !== void 0) fold.setTail(event.seq);
		}
		clearTransaction(id);
		return {
			fromTurn: transaction.fromTurn,
			executed: true,
			truncated: marker?.range != null,
			restored,
			skipped: [],
			summary: summarize({
				fromTurn: transaction.fromTurn,
				restored,
				skipped: [],
				truncation: marker?.range ?? null
			})
		};
	}
};
//#endregion
//#region src/rollback-state-purge.ts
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
/** The `storages` subtree every rollback store lives under. */
function storageRoot() {
	const home = process.env.DSH_HOME?.trim() || join(homedir(), ".dsh");
	return join(home, "storages", "dsh-rollback");
}
/** UTF-16LE hex — the key shape `checkpoints-v2` and `recovery-gaps-v1` use. */
function encodedId(sessionId) {
	return Buffer.from(sessionId, "utf16le").toString("hex");
}
/** SHA-256 hex — the key shape `transactions-v1` and `rescues-v1` use. */
function hashedId(sessionId) {
	return createHash("sha256").update(sessionId).digest("hex");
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
function rollbackStateOf(sessionId) {
	const root = storageRoot();
	let pending = false;
	try {
		pending = existsSync(transactionFile(sessionId));
	} catch {
		pending = false;
	}
	let gaps = 0;
	try {
		gaps = loadRecoveryGaps(sessionId).length;
	} catch {
		gaps = 0;
	}
	const paths = pathsOf(root, sessionId);
	const removable = pending || gaps > 0 || paths.some((path) => existsSync(path));
	return {
		pending,
		gaps,
		removable,
		purge: async () => {
			const removed = [];
			for (const path of pathsOf(root, sessionId)) try {
				if (!existsSync(path)) continue;
				rmSync(path, {
					recursive: true,
					force: true
				});
				removed.push(path);
			} catch {}
			try {
				const rescueDir = join(root, "rescues-v1", hashedId(sessionId));
				if (existsSync(rescueDir) && statSync(rescueDir).isDirectory() && readdirSync(rescueDir).length === 0) {
					rmSync(rescueDir, {
						recursive: true,
						force: true
					});
					removed.push(rescueDir);
				}
			} catch {}
			return removed;
		}
	};
}
/**
* Every path one session can own across the rollback stores.
* @param root - the `storages/dsh-rollback` root.
* @param sessionId - the session whose paths are wanted.
* @returns the candidate paths, existing or not.
*/
function pathsOf(root, sessionId) {
	const hex = encodedId(sessionId);
	const hashed = hashedId(sessionId);
	return [
		join(root, "checkpoints-v2", "sessions", `s-${hex}.jsonl`),
		join(root, "checkpoints-v2", `${sessionId.replace(/[\\/:*?"<>|]/g, "_")}.jsonl`),
		join(root, "baselines-v1", `s-${hex}.json`),
		join(root, "recovery-gaps-v1", `s-${hex}.json`),
		join(root, "transactions-v1", `${hashed}.json`),
		join(root, "rescues-v1", hashed)
	];
}
//#endregion
//#region src/session-delete.ts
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
/** The route the browser half calls. */
const DELETE_PATH = "/api/session-delete.delete";
/** A JSON response that is never cached. */
const json = (value, status = 200) => Response.json(value, {
	status,
	headers: { "cache-control": "no-store" }
});
/**
* Whether one value is usable as a session id: a non-empty, bounded string.
* @param value - the candidate value.
* @returns whether it can be treated as a session id.
*/
const isSessionId = (value) => typeof value === "string" && value.length > 0 && value.length <= 512;
/** Everything one session owns on disk and in derived stores. */
var SessionDeleteCommands = class {
	ctx;
	/** @param ctx - Host context carrying the registries this plugin coordinates. */
	constructor(ctx) {
		this.ctx = ctx;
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
	service(name) {
		try {
			return this.ctx.get(name);
		} catch {
			return;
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
	requireService(name) {
		const service = this.service(name);
		if (service === void 0) throw failed("session/delete-unsupported", `this DSH build provides no "${name}" service, so the session cannot be deleted`, { service: name });
		return service;
	}
	/**
	* Delete one session and all of its derived state, including its subagent
	* lineage and the rollback stores that point at it.
	* @param sessionId - the root session identity.
	* @returns the root identity and every session that was deleted with it.
	*/
	async delete(sessionId) {
		const persistence = this.requireService("sessionPersistence");
		const registry = this.requireService("workspaceRegistry");
		const lineage = await this.collectLineage(sessionId);
		const active = [];
		for (const id of lineage) {
			const activity = await this.ctx.waterfall("workspace/session-activity", { sessionId: id }, () => Promise.resolve([]));
			if (activity.length > 0) active.push({
				sessionId: id,
				activity
			});
		}
		if (active.length > 0) throw failed("session/delete-active", `session "${sessionId}" still has running work in its lineage; stop it before deleting`, {
			sessionId,
			active
		});
		const pending = [];
		for (const id of lineage) {
			const state = rollbackStateOf(id);
			if (state.pending) pending.push({
				sessionId: id,
				rollback: state
			});
		}
		if (pending.length > 0) throw failed("session/delete-rollback-pending", `session "${sessionId}" has a pending rollback transaction; run /rollback retry or /rollback abort before deleting`, {
			sessionId,
			pending
		});
		const headers = /* @__PURE__ */ new Map();
		for (const id of lineage) headers.set(id, await this.readHeader(id));
		for (const id of [...lineage].reverse()) await this.releaseLive(id);
		try {
			const cache = this.service("sessionProjectionCache");
			if (cache !== void 0) {
				const table = cache.requireTable();
				for (const id of lineage) await table.delete(id);
			}
		} catch (error) {
			this.ctx.logger.warn(`session-delete: clearing the projection cache for the "${sessionId}" lineage failed: ${String(error)}`);
		}
		for (const id of lineage) try {
			const logPath = persistence.locate(headers.get(id)).path;
			await rm(dirname(logPath), {
				recursive: true,
				force: true
			});
		} catch (error) {
			this.ctx.logger.warn(`session-delete: removing the log directory for "${id}" failed: ${String(error)}`);
		}
		for (const id of lineage) {
			for (const entity of [...registry.entities.values()]) {
				if (!entity.record.sessionIds.includes(id)) continue;
				try {
					await entity.detachSession(id);
				} catch (error) {
					this.ctx.logger.warn(`session-delete: detaching "${id}" from workspace "${entity.id}" failed: ${String(error)}`);
				}
			}
			if (registry.archivedSessionIds.includes(id)) await registry.unarchiveSession(id).catch((error) => {
				this.ctx.logger.warn(`session-delete: unarchiving "${id}" failed: ${String(error)}`);
			});
			if (registry.pinnedSessionIds.includes(id)) await registry.unpinSession(id).catch((error) => {
				this.ctx.logger.warn(`session-delete: unpinning "${id}" failed: ${String(error)}`);
			});
		}
		for (const id of lineage) try {
			await rollbackStateOf(id).purge();
		} catch (error) {
			this.ctx.logger.warn(`session-delete: purging the rollback stores for "${id}" failed: ${String(error)}`);
		}
		return {
			sessionId,
			deletedSessionIds: lineage
		};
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
	async releaseLive(sessionId) {
		const agents = this.service("agents");
		const sessions = this.service("sessions");
		const agent = agents?.get(sessionId);
		if (agent !== void 0) {
			try {
				agent.cancel({ kind: "disposed" });
			} catch (error) {
				this.ctx.logger.warn(`session-delete: cancelling the live agent for "${sessionId}" failed: ${String(error)}`);
			}
			try {
				await agent.whenIdle?.();
			} catch (error) {
				this.ctx.logger.warn(`session-delete: waiting for the live agent "${sessionId}" to go idle failed: ${String(error)}`);
			}
			try {
				await agent.scope?.dispose?.();
			} catch (error) {
				this.ctx.logger.warn(`session-delete: disposing the agent scope for "${sessionId}" failed: ${String(error)}`);
			}
			await this.closeWriteHandle(sessionId);
			try {
				const entry = agents.store?.get?.(sessionId);
				if (entry === void 0) this.ctx.logger.warn(`session-delete: could not unregister the live agent "${sessionId}" — the agent store no longer exposes its entry; the registration will be reclaimed when the app restarts`);
				else entry.detach?.();
			} catch (error) {
				this.ctx.logger.warn(`session-delete: unregistering the agent for "${sessionId}" failed: ${String(error)}`);
			}
		}
		if (sessions?.get?.(sessionId) !== void 0) try {
			const entry = sessions.store?.get?.(sessionId);
			if (entry === void 0) this.ctx.logger.warn(`session-delete: could not unregister the live session "${sessionId}" — the session store no longer exposes its entry, so it may keep appearing in the sidebar until the app restarts`);
			else entry.detach?.();
		} catch (error) {
			this.ctx.logger.warn(`session-delete: unregistering the session "${sessionId}" failed: ${String(error)}`);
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
	async closeWriteHandle(sessionId) {
		let handle;
		try {
			handle = this.service("sessionPersistence")?.tracker?.writers?.get?.(sessionId);
		} catch (error) {
			this.ctx.logger.warn(`session-delete: could not reach the persistence write handle for "${sessionId}": ${String(error)}`);
			return;
		}
		if (handle === void 0 || handle === null) return;
		if (typeof handle.close !== "function") {
			this.ctx.logger.warn(`session-delete: the persistence write handle for "${sessionId}" exposes no close(); the log directory may stay locked`);
			return;
		}
		try {
			await handle.close();
		} catch (error) {
			this.ctx.logger.warn(`session-delete: closing the persistence write handle for "${sessionId}" failed: ${String(error)}`);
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
	async collectLineage(sessionId) {
		const childrenOf = await this.childrenByParent();
		const lineage = [sessionId];
		const visited = /* @__PURE__ */ new Set([sessionId]);
		const queue = [sessionId];
		while (queue.length > 0) {
			const current = queue.shift();
			for (const child of childrenOf.get(current) ?? []) {
				if (visited.has(child)) continue;
				visited.add(child);
				lineage.push(child);
				queue.push(child);
			}
		}
		return lineage;
	}
	/**
	* Build the subagent child map from every durable and live header.
	* @returns each parent session id mapped to its subagent children's ids.
	*/
	async childrenByParent() {
		const childrenOf = /* @__PURE__ */ new Map();
		for (const header of await this.listHeaders()) {
			if (header.origin !== "subagent") continue;
			if (header.parentSession === void 0) continue;
			const siblings = childrenOf.get(header.parentSession);
			if (siblings === void 0) childrenOf.set(header.parentSession, [header.id]);
			else siblings.push(header.id);
		}
		return childrenOf;
	}
	/**
	* Every session header this process can see: the durable listing plus the
	* live store, so a lineage that includes an unmaterialized session is still
	* complete.
	* @returns the headers, live entries preferred over stored snapshots.
	*/
	async listHeaders() {
		const headers = [];
		const seen = /* @__PURE__ */ new Set();
		for (const session of this.service("sessions")?.list() ?? []) {
			if (seen.has(session.id)) continue;
			seen.add(session.id);
			headers.push(session.header);
		}
		for (const snapshot of await this.requireService("sessionPersistence").list()) {
			if (seen.has(snapshot.header.id)) continue;
			seen.add(snapshot.header.id);
			headers.push(snapshot.header);
		}
		return headers;
	}
	/**
	* Read one session header from the live store or the durable listing, so the
	* project directory that owns its log can be resolved.
	* @param sessionId - session identity.
	* @returns the session header.
	*/
	async readHeader(sessionId) {
		const live = this.service("sessions")?.get(sessionId);
		if (live !== void 0) return live.header;
		const header = (await this.requireService("sessionPersistence").list()).find((snapshot) => snapshot.header.id === sessionId)?.header;
		if (header === void 0) throw failed("session/not-found", `session "${sessionId}" is not live and has no stored log`, { sessionId });
		return header;
	}
};
/**
* Build a tagged failure the route turns into a status code and a JSON body.
* @param code - stable failure code.
* @param message - the human diagnostic.
* @param details - structured payload for the caller.
* @returns the tagged error.
*/
function failed(code, message, details) {
	const error = new Error(message);
	error.code = code;
	error.details = details;
	return error;
}
/** The HTTP status one failure code maps to. */
const STATUS_OF = {
	"session/not-found": 404,
	"session/delete-active": 409,
	"session/delete-rollback-pending": 409,
	"session/delete-unsupported": 501
};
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
function applySessionDelete(ctx) {
	const commands = new SessionDeleteCommands(ctx);
	ctx.inject(["connection"], (scope) => {
		const connection = scope.get?.("connection") ?? scope.connection;
		if (connection === void 0 || typeof connection.fetch?.register !== "function") {
			ctx.logger.warn("session-delete: the resolved Connection exposes no fetch.register, so the delete route is not registered; the sidebar action will fail");
			return;
		}
		scope.effect(() => connection.fetch.register({
			path: DELETE_PATH,
			methods: ["POST"],
			requestBody: "buffered",
			fetch: async (request) => {
				let body;
				try {
					body = await request.json();
				} catch {
					return json({ error: "bad request" }, 400);
				}
				const sessionId = body?.sessionId;
				if (!isSessionId(sessionId)) return json({ error: "bad request" }, 400);
				try {
					return json(await commands.delete(sessionId));
				} catch (error) {
					const code = typeof error?.code === "string" ? error.code : "session/delete-failed";
					ctx.logger.warn(`session-delete: deleting "${sessionId}" failed: ${String(error)}`);
					return json({
						error: code,
						message: error instanceof Error ? error.message : String(error),
						...error?.details === void 0 ? {} : { details: error.details }
					}, STATUS_OF[code] ?? 500);
				}
			}
		}), "session-delete: delete route");
	});
}
//#endregion
//#region src/index.ts
const name = "session-rollback-cascade";
/**
* Required services. `tools` is deliberately absent: this plugin listens to
* `tools/pre-execute`, `tools/execute` and `tools/result`, which are EVENTS and need no service, and
* the model tool that once needed the service was removed in 0.2.0 — so naming it
* here bought nothing while carrying the one failure this list can cause. A name no
* build provides parks the whole host half in "pending" forever: no apply, no
* command, no observers, and no error anywhere. One fewer name is one fewer way for
* a future core to silently kill the plugin.
*/
const inject = [
	"fs",
	"sessions",
	"commands",
	"sandboxPolicy",
	"attachments"
];
/**
* The delete half's services are NOT added to the list above.
*
* Cordis reads a plain array as a REQUIRED set, and it also builds the fibre's
* service-lookup table from it. That has two consequences, and the merged bundle
* has to satisfy both:
*
*  - A name no build provides parks the whole host half in "pending" forever, so
*    a single speculative name would disable rollback too. The list therefore
*    stays the rollback half's own set.
*  - A name NOT in the list cannot be reached with `ctx.get(name)` — that returns
*    `undefined` no matter when it is called, because `_getImpl` keys the store by
*    this table. This is exactly how the delete route failed to register on its
*    first release: it asked `ctx.get('connection')` and got nothing, so the
*    browser's POST answered 404 while rollback kept working.
*
* So the delete half declares what it needs with `ctx.inject([...])` inside
* `applySessionDelete`: that adds the dependency for that scope alone, waits for
* the provider without blocking the plugin, and runs the registration once it is
* active.
*/
const WINDOW_HINT = "(仅最近 10 轮)";
/**
* Runtime context the model reads every request. Bounded scans cover only paths already
* registered by file tools or durable baselines; arbitrary shell, user-terminal and
* unregistered workspace changes remain outside the rollback evidence boundary.
*/
const FILE_TOOL_HINT = "Rollback tracks write/edit results plus bounded before/after scans of explicitly watched paths after tool execution and turn boundaries; it does not provide full arbitrary-shell, terminal, or workspace coverage. Use file tools for reliable capture.";
/** Format a plan's affected-file list into a human-readable text block. */
function planText(plan, header) {
	const lines = [header];
	for (const file of plan.restored) {
		const tag = file.action === "delete" ? "[删除]" : file.action === "recover" ? "[找回]" : "[恢复]";
		lines.push(`  ${tag} ${file.path}`);
	}
	for (const file of plan.skipped) lines.push(`  [跳过] ${file.path}（${file.reason}）`);
	lines.push(`RollbackConflicts: ${JSON.stringify(plan.restored.filter((file) => file.conflict).map((file) => file.path))}`);
	lines.push(`  对话截断：${plan.truncation === null ? "否" : "将截断"}`);
	return lines.join("\n");
}
/** List the turns the sliding window can still roll back to. */
function listText(service, session) {
	const turns = service.availableTurns(session);
	if (turns.length === 0) return `当前会话没有可回退的轮次。${WINDOW_HINT}`;
	return `可回退到的轮次：${turns.join(", ")} ${WINDOW_HINT}`;
}
function apply(ctx) {
	const service = new RollbackService(ctx);
	try {
		applySessionDelete(ctx);
	} catch (error) {
		ctx.logger.warn(`session-delete: the delete route failed to register: ${String(error)}`);
	}
	installRootWriteFallback(ctx);
	ctx.inject(["systemPrompt"], (scope) => {
		scope.systemPrompt.context({
			name: "rollback:file-tools",
			order: 199,
			text: () => FILE_TOOL_HINT
		});
	});
	ctx.commands.register({
		name: "rollback",
		description: "回退到某轮对话发起前 / Roll back to before a turn",
		input: { hint: "（从弹窗选择命令）" },
		async handler(invocation) {
			const session = ctx.sessions.get(invocation.agent.id);
			if (session === void 0) return {
				kind: "error",
				text: "回退失败：目标会话已不可用。"
			};
			const raw = invocation.rawInput.trim();
			const internal = raw.startsWith("--internal ");
			const query = internal ? raw.slice(11).trim() : raw;
			try {
				if (internal && query.startsWith("file ")) {
					const match = /^file\s+(\d+)\s+(\S+)$/.exec(query);
					if (match === null) return {
						kind: "error",
						text: "无效附件查询。"
					};
					const exported = await exportTurnFile(ctx, session, Number(match[1]), match[2], invocation.signal);
					return {
						kind: "success",
						text: JSON.stringify(exported)
					};
				}
				if (query === "" || query === "list") return {
					kind: "success",
					text: listText(service, session)
				};
				if (internal && (query === "retry" || query === "abort" || /^--apply\b/.test(query) || /^\d+$/.test(query))) return {
					kind: "error",
					text: "内部回退查询仅支持 list、state、preview、file。"
				};
				if (query === "retry" || query === "abort") return {
					kind: "success",
					text: (await service.recover(session, query === "abort", invocation.signal)).summary
				};
				if (query === "latest") {
					const latest = service.foldFor(session).snapshots().at(-1)?.turn;
					if (latest === void 0) return {
						kind: "error",
						text: `当前会话没有可回退的轮次。${WINDOW_HINT}`
					};
					return {
						kind: "success",
						text: (await service.execute(session, latest, invocation.signal)).summary
					};
				}
				if (query === "rescues" || query === "rescue") {
					const points = service.rescueList(session);
					if (points.length === 0) return {
						kind: "success",
						text: "当前会话没有文件救援点。"
					};
					return {
						kind: "success",
						text: points.map((point) => `救援点 ${point.id}：第 ${point.fromTurn} 轮，${point.committedAt}，文件 ${point.files.join("、") || "无"}`).join("\n")
					};
				}
				if (query === "diagnose") return {
					kind: "success",
					text: JSON.stringify(await service.diagnose(session), null, 2)
				};
				if (query === "state") return {
					kind: "success",
					text: boundaryTextOf(session)
				};
				if (query.startsWith("preview")) {
					const turn = Number(query.slice(7).trim());
					if (!Number.isSafeInteger(turn) || turn < 1) return { kind: "success" };
					const plan = await service.preview(session, turn);
					return {
						kind: "success",
						text: `${planText(plan, `回退到第 ${turn} 轮发起前，受影响文件：`)}\n版本 ${plan.version}`
					};
				}
				const applyMatch = /^--apply\s+(\d+)\s+(\d+)$/.exec(raw);
				const turn = applyMatch !== null ? Number(applyMatch[1]) : Number(raw);
				const expectedVersion = applyMatch?.[2] === void 0 ? void 0 : Number(applyMatch[2]);
				if (!Number.isSafeInteger(turn) || turn < 1 || expectedVersion !== void 0 && !Number.isSafeInteger(expectedVersion)) return { kind: "success" };
				return {
					kind: "success",
					text: (await service.execute(session, turn, invocation.signal, expectedVersion)).summary
				};
			} catch (error) {
				return {
					kind: "error",
					text: `回退失败：${error instanceof Error ? error.message : String(error)}`
				};
			}
		}
	});
}
//#endregion
export { apply, inject, name };
