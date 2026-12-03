window.__ModuleLoader__.load({
	id: "dsh-session-rollback-cascade",
	factory: (require) => {
		var module = { exports: {} };
		var exports = module.exports;
		Object.defineProperty(exports, Symbol.toStringTag, { value: "Module" });
		Object.defineProperty(exports, Symbol.toStringTag, { value: "Module" });
		//#region \0rolldown/runtime.js
		var __create = Object.create;
		var __defProp = Object.defineProperty;
		var __getOwnPropDesc = Object.getOwnPropertyDescriptor;
		var __getOwnPropNames = Object.getOwnPropertyNames;
		var __getProtoOf = Object.getPrototypeOf;
		var __hasOwnProp = Object.prototype.hasOwnProperty;
		var __copyProps = (to, from, except, desc) => {
			if (from && typeof from === "object" || typeof from === "function") for (var keys = __getOwnPropNames(from), i = 0, n = keys.length, key; i < n; i++) {
				key = keys[i];
				if (!__hasOwnProp.call(to, key) && key !== except) __defProp(to, key, {
					get: ((k) => from[k]).bind(null, key),
					enumerable: !(desc = __getOwnPropDesc(from, key)) || desc.enumerable
				});
			}
			return to;
		};
		var __toESM = (mod, isNodeMode, target) => (target = mod != null ? __create(__getProtoOf(mod)) : {}, __copyProps(isNodeMode || !mod || !mod.__esModule || !__hasOwnProp.call(mod, "default") ? __defProp(target, "default", {
			value: mod,
			enumerable: true
		}) : target, mod));
		//#endregion
		let react = require("react");
		react = __toESM(react, 1);
		let react_dom = require("react-dom");
		let _deepseek_ai_dsh_client_ui_primitives = require("@deepseek-ai/dsh-client-ui-primitives");
		/** Reject invalid references before a command is built; reserve the entire batch up front. */
		function planFileRestores(attachments, turn) {
			const allowed = /* @__PURE__ */ new Set();
			let reserved = 0;
			for (const [index, item] of attachments.entries()) {
				if (item.kind !== "file") continue;
				const ref = item.attachment;
				if (!Number.isSafeInteger(turn) || turn < 1 || typeof ref?.attachmentId !== "string" || !/^[^\s"'\\]+$/.test(ref.attachmentId) || !Number.isSafeInteger(ref?.bytes) || ref.bytes < 0 || ref.bytes > 8388608 || ref.bytes > 33554432 - reserved) continue;
				reserved += ref.bytes;
				allowed.add(index);
			}
			return allowed;
		}
		/** Decode a canonical base64 Host export, checking size before allocating decoded bytes. */
		function decodeRestoredFile(text, expectedBytes) {
			if (typeof text !== "string") throw new TypeError("Missing file export");
			const payload = JSON.parse(text);
			if (payload === null || typeof payload !== "object" || Array.isArray(payload)) throw new TypeError("Invalid file export");
			const { name, bytes, data } = payload;
			if (typeof name !== "string" || typeof bytes !== "number" || !Number.isSafeInteger(bytes) || bytes < 0 || bytes > 8388608 || bytes !== expectedBytes || typeof data !== "string" || data.length !== 4 * Math.ceil(bytes / 3) || !/^[A-Za-z0-9+/]*={0,2}$/.test(data)) throw new TypeError("Invalid file export");
			const binary = atob(data);
			if (binary.length !== bytes || btoa(binary) !== data) throw new TypeError("Invalid file bytes");
			const decoded = new Uint8Array(bytes);
			for (let i = 0; i < bytes; i++) decoded[i] = binary.charCodeAt(i);
			return {
				name,
				decoded
			};
		}
		//#endregion
		//#region src/core/rollback-guard.ts
		/**
		* The rollback-able turns named by the host's `/rollback list` text, ascending.
		*
		* The same parse as {@link oldestTurnOf}, for the caller that needs every turn
		* rather than just the floor — the `/rollback` picker offers one entry per turn.
		* Only the comma-separated run of numbers DIRECTLY after the marker counts: the
		* line also carries a window hint with a number of its own ("仅最近 10 轮"), and
		* folding that one in would offer a turn that cannot be rolled back.
		* @param text - the command's output, as the client received it.
		* @returns the turns, ascending; `[]` when the text names none; null when the
		* text is not a list this function recognizes (which is "unknown", not "none").
		*/
		function turnsOf(text) {
			if (text === null || text === void 0 || text === "") return null;
			const marker = text.includes("：") ? "：" : text.includes(":") ? ":" : null;
			if (marker === null) return null;
			const list = /^\s*((?:\d+\s*,\s*)*\d+)/.exec(text.slice(text.indexOf(marker) + 1));
			if (list === null) return [];
			return list[1].split(",").map((part) => Number(part.trim())).filter((turn) => Number.isSafeInteger(turn) && turn >= 1);
		}
		/**
		* The oldest rollback-able turn named by the host's `/rollback list` text.
		*
		* The action entries read the range from that command's human-readable output, so the
		* parse lives here where a test can pin it. Only the comma-separated run of numbers
		* DIRECTLY after the marker counts: the same line carries a window hint with a number
		* of its own ("仅最近 10 轮"), and folding that one into the range would disable turns
		* that are perfectly rollback-able.
		*
		* A marker with no numbers means the host can roll back nothing (`Infinity`, so every
		* entry greys out). Text this function does not recognize yields null — "unknown",
		* which blocks nothing: the host refuses out-of-range targets itself, so the cost of
		* not knowing is a refused click rather than a disabled button.
		* @param text - the command's output, as the client received it.
		* @returns the oldest available turn, or null when the text says nothing usable.
		*/
		function oldestTurnOf(text) {
			const turns = turnsOf(text);
			if (turns === null) return null;
			return turns.length === 0 ? Number.POSITIVE_INFINITY : Math.min(...turns);
		}
		//#endregion
		//#region src/client/command-completion.ts
		const ROLLBACK_SUBCOMMANDS = [
			"latest",
			"list",
			"preview",
			"state",
			"rescues",
			"diagnose",
			"retry",
			"abort"
		];
		/** Only the claimed bare command may open the menu. Never replace existing arguments. */
		function isBareClaimedRollback(input) {
			return input.phase === "claimed" && input.claim?.name === "rollback" && input.claim.token.trim() === "/rollback" && /^\/rollback\s+[a-z]*$/i.test(input.draft) && (input.occurrences?.length ?? 0) === 0;
		}
		/** Append at the document end without replacing the existing command token/claim. */
		function rollbackCompletion(input, command, turn) {
			if (!isBareClaimedRollback(input) || !ROLLBACK_SUBCOMMANDS.includes(command)) return null;
			if (command === "preview" && (!Number.isSafeInteger(turn) || turn < 1)) return null;
			if (command !== "preview" && turn !== void 0) return null;
			const start = input.draft.startsWith("/rollback ") ? 10 : input.draft.length;
			return {
				text: command === "preview" ? `preview ${turn}` : command,
				span: {
					start,
					end: input.draft.length,
					draftRev: input.draftRev
				}
			};
		}
		//#endregion
		//#region src/client/command-menu.ts
		function RollbackCommandMenu(props) {
			const input = props.useInput((state) => state);
			const bare = isBareClaimedRollback(input);
			const filter = input.draft.slice(9).trimStart().split(/\s+/)[0]?.toLowerCase() ?? "";
			const [open, setOpen] = react.useState(false);
			const [preview, setPreview] = react.useState(false);
			const [turns, setTurns] = react.useState([]);
			const [loading, setLoading] = react.useState(false);
			const [error, setError] = react.useState("");
			const [selected, setSelected] = react.useState(0);
			const [turnIndex, setTurnIndex] = react.useState(0);
			const previous = react.useRef(false);
			const root = react.useRef(null);
			const current = react.useRef(input);
			current.current = input;
			const matches = ROLLBACK_SUBCOMMANDS.filter((command) => !filter || command.startsWith(filter));
			react.useEffect(() => {
				previous.current = false;
				setOpen(false);
				setPreview(false);
				setError("");
			}, [props.sessionId]);
			react.useEffect(() => {
				if (bare && !previous.current) {
					setOpen(true);
					setPreview(false);
					setSelected(0);
					setError("");
				}
				if (!bare) {
					setOpen(false);
					setPreview(false);
				}
				previous.current = bare;
			}, [bare, props.sessionId]);
			react.useEffect(() => {
				if (open && !preview && matches.length === 0) setOpen(false);
				if (selected >= matches.length) setSelected(0);
			}, [
				open,
				preview,
				matches.length,
				selected
			]);
			react.useEffect(() => {
				if (!open || !preview) return;
				let valid = true;
				setLoading(true);
				setError("");
				setTurns([]);
				props.list().then((text) => {
					if (valid) {
						setTurns((turnsOf(text) ?? []).slice().reverse());
						setTurnIndex(0);
					}
				}).catch(() => {
					if (valid) setError(props.t("picker.loadError"));
				}).finally(() => {
					if (valid) setLoading(false);
				});
				return () => {
					valid = false;
				};
			}, [
				open,
				preview,
				props.sessionId
			]);
			const choose = (command, turn) => {
				if (command === "preview" && turn === void 0) {
					setPreview(true);
					return;
				}
				const completion = rollbackCompletion(current.current, command, turn);
				if (completion === null || !props.inputActions.insertText(completion.text, completion.span)) {
					setError(props.t("picker.changed"));
					return;
				}
				setOpen(false);
				setPreview(false);
			};
			react.useEffect(() => {
				if (!open) return;
				const onKey = (event) => {
					if (event.isComposing || event.ctrlKey || event.altKey || event.metaKey) return;
					if (![
						"Escape",
						"ArrowUp",
						"ArrowDown",
						"Enter",
						"Tab"
					].includes(event.key)) return;
					if (!(root.current?.closest("[data-composer-card]") ?? root.current)?.contains(event.target)) return;
					event.preventDefault();
					event.stopImmediatePropagation();
					if (event.key === "Escape") {
						if (preview) setPreview(false);
						else setOpen(false);
						return;
					}
					if (event.key === "Tab") {
						setOpen(false);
						return;
					}
					const count = preview ? turns.length : matches.length;
					if (!count) return;
					if (event.key === "ArrowUp" || event.key === "ArrowDown") {
						const delta = event.key === "ArrowUp" ? -1 : 1;
						if (preview) setTurnIndex((i) => (i + delta + count) % count);
						else setSelected((i) => (i + delta + count) % count);
					} else if (preview) choose("preview", turns[turnIndex]);
					else choose(matches[selected]);
				};
				const outside = (event) => {
					if (!root.current?.contains(event.target)) setOpen(false);
				};
				document.addEventListener("keydown", onKey, true);
				document.addEventListener("pointerdown", outside, true);
				return () => {
					document.removeEventListener("keydown", onKey, true);
					document.removeEventListener("pointerdown", outside, true);
				};
			}, [
				open,
				preview,
				turns,
				matches,
				selected,
				turnIndex
			]);
			if (!open || !bare) return null;
			const row = (label, detail, active, click) => react.createElement("button", {
				key: label,
				type: "button",
				className: "rbk-completion-row",
				"aria-selected": active,
				onPointerDown: (e) => e.preventDefault(),
				onClick: click
			}, react.createElement("strong", null, label), react.createElement("small", null, detail));
			return react.createElement("div", {
				ref: root,
				className: "rbk-completion",
				role: "dialog",
				"aria-label": props.t("picker.commands")
			}, react.createElement("div", { className: "rbk-completion-heading" }, props.t("picker.enterHint")), react.createElement("div", { className: "rbk-completion-columns" }, react.createElement("div", {
				role: "listbox",
				"aria-label": props.t("picker.commands")
			}, ...matches.map((command, i) => row(command, props.t(`picker.${command}`), preview ? command === "preview" : selected === i, () => {
				setSelected(i);
				choose(command);
			}))), preview ? react.createElement("div", {
				role: "listbox",
				"aria-label": props.t("picker.preview")
			}, react.createElement("div", { className: "rbk-completion-heading" }, props.t("picker.previewBack")), loading ? props.t("dialog.analyzing") : turns.length ? turns.map((turn, i) => row(`preview ${turn}`, "", i === turnIndex, () => choose("preview", turn))) : props.t("picker.empty")) : null), error ? react.createElement("div", {
				role: "alert",
				className: "rbk-completion-heading"
			}, error) : null);
		}
		//#endregion
		//#region src/core/turn-entry.ts
		/**
		* Whether the turn footer is the only place this turn's rollback entry can go.
		* @param closing - the turn's closing assistant node, or null/undefined without one.
		* @returns true when the assistant action strip cannot offer the entry.
		*/
		function footerEntryNeeded(closing) {
			if (closing === null || closing === void 0) return true;
			const messageId = closing.finalNode?.messageId;
			return typeof messageId !== "string" || messageId === "";
		}
		/** The seat every supported build declares the turn-footer extension under. */
		const TURN_TAIL_SLOT = "conversation.chat.turnTail";
		/**
		* The registration options for one spelling of the turn-footer seat.
		*
		* Only the keys that spelling declares are emitted: the list form is rejected
		* without `id` and the chain form without `select`, and a chain entry's shape is
		* easy to get wrong in the other direction too — handing a list seat a `select`
		* is what left a silently empty row behind the last time.
		* @param shape - the spelling this build takes.
		* @param fields - every field the two spellings might need.
		* @returns the options object to hand `ctx.slots.register`.
		*/
		function turnTailRegistration(shape, fields) {
			return shape === "list" ? {
				name: TURN_TAIL_SLOT,
				id: fields.id,
				order: fields.order,
				locale: fields.locale
			} : {
				name: TURN_TAIL_SLOT,
				select: fields.select,
				locale: fields.locale
			};
		}
		/**
		* The other spelling to retry with, after one was refused for its shape.
		* @param shape - the spelling that was refused.
		* @returns the spelling to try next.
		*/
		function otherTurnTailShape(shape) {
			return shape === "list" ? "chain" : "list";
		}
		/**
		* Whether a turn-footer registration was refused because this build wants the
		* other spelling.
		*
		* The slot core names the seat and the option it is missing
		* (`list slot "conversation.chat.turnTail" requires options.id`), so the refusal is
		* recognised by both. Anything else — an undeclared seat, a duplicate cell — is a
		* real failure and must reach the caller rather than be papered over by a retry.
		* @param error - whatever `ctx.slots.register` threw.
		* @returns true when retrying with {@link otherTurnTailShape} is the right response.
		*/
		function isTurnTailShapeRejection(error) {
			const message = error instanceof Error ? error.message : String(error);
			if (!message.includes("conversation.chat.turnTail")) return false;
			return message.includes("requires options.id") || message.includes("requires options.select");
		}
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
		//#endregion
		//#region src/core/rollback-boundary.ts
		function nonnegativeInteger(value) {
			return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
		}
		/** Invalid or legacy boundary-only responses are unknown, never permission to hide. */
		function parseStateLine(text) {
			if (typeof text !== "string") return void 0;
			const line = text.split(/\r?\n/).find((line) => /^\s*状态\s+/.test(line));
			if (line === void 0) return void 0;
			let value;
			try {
				value = JSON.parse(line.replace(/^\s*状态\s+/, ""));
			} catch {
				return;
			}
			if (value === null || typeof value !== "object") return void 0;
			const state = value;
			if (typeof state.sessionId !== "string" || state.sessionId === "" || !nonnegativeInteger(state.version)) return void 0;
			if (!Array.isArray(state.turns) || !Array.isArray(state.ranges)) return void 0;
			if (!state.turns.every((turn) => nonnegativeInteger(turn) && turn >= 1)) return void 0;
			if (new Set(state.turns).size !== state.turns.length) return void 0;
			const ranges = [];
			for (const item of state.ranges) {
				if (item === null || typeof item !== "object") return void 0;
				const range = item;
				if (!nonnegativeInteger(range.start) || !nonnegativeInteger(range.end) || range.start > range.end) return void 0;
				ranges.push({
					start: range.start,
					end: range.end
				});
			}
			return {
				sessionId: state.sessionId,
				version: state.version,
				turns: state.turns,
				ranges
			};
		}
		//#endregion
		//#region src/core/turn-rail.ts
		/** The attribute a turn tail publishes its turn on (`TurnTailNodeView`). */
		const TURN_TAIL_ATTR = "data-turn-tail";
		/** The attribute the process row's button publishes its turn on (`TurnProcessNodeView`). */
		const TURN_PROCESS_ATTR = "data-turn-process";
		/**
		* A turn number carried in an attribute, or null when the attribute is absent or junk.
		*
		* `Number('')` is 0 and `Number('7px')` is NaN, so both ends are checked: an empty or
		* unreadable attribute must answer "no turn", never turn 0.
		* @param raw - the attribute value, as read.
		* @returns the turn, or null when there is no usable number.
		*/
		function turnFromAttribute(raw) {
			if (raw === null || raw === void 0 || !/^(0|[1-9]\d*)$/.test(raw.trim())) return null;
			const turn = Number(raw.trim());
			return Number.isSafeInteger(turn) && turn >= 0 ? turn : null;
		}
		/**
		* Read a seat's own official data-chat-turn first; a group never borrows a child turn.
		* Legacy tail/process attributes remain a fallback only for a node seat without the
		* official attribute. A malformed official attribute is unknown, not a fallback hint.
		*/
		function turnOfTurnLevelSeat(el) {
			const official = el.getAttribute("data-chat-turn");
			if (official !== null) return turnFromAttribute(official);
			if (el.getAttribute("data-chat-group-key") !== null) return null;
			const own = el.getAttribute(TURN_TAIL_ATTR) ?? el.getAttribute(TURN_PROCESS_ATTR);
			if (own !== null) return turnFromAttribute(own);
			return turnFromAttribute(el.querySelector(`[${TURN_TAIL_ATTR}]`)?.getAttribute(TURN_TAIL_ATTR) ?? el.querySelector(`[${TURN_PROCESS_ATTR}]`)?.getAttribute(TURN_PROCESS_ATTR));
		}
		//#endregion
		//#region src/client/rollback-state.ts
		/** A response may update only its own session and may not move state backwards. */
		function stateForSession(text, sessionId, current) {
			const next = parseStateLine(text);
			if (next === void 0 || next.sessionId !== sessionId) return null;
			if (current?.sessionId === sessionId && next.version < current.version) return current;
			return next;
		}
		/** The stable identity contract; a flow key is a render key, not a node identity. */
		function seatIdentity(el) {
			const node = el.getAttribute("data-chat-node-key");
			if (node !== null && node !== "") return {
				kind: "node",
				key: node
			};
			const group = el.getAttribute("data-chat-group-key");
			return group !== null && group !== "" ? {
				kind: "group",
				key: group
			} : null;
		}
		/** Unknown seats remain visible; neither missing snapshot membership nor flow keys revoke them. */
		function isRevokedSeat(el, state, seqOf) {
			const identity = seatIdentity(el);
			if (identity === null) return false;
			const turn = identity.kind === "group" ? turnFromAttribute(el.getAttribute("data-chat-turn")) : turnOfTurnLevelSeat(el);
			if (turn !== null && state.turns.includes(turn)) return true;
			if (identity.kind === "group") return false;
			const seq = seqOf(identity.key);
			return typeof seq === "number" && Number.isSafeInteger(seq) && seq >= 0 && state.ranges.some((range) => seq >= range.start && seq <= range.end);
		}
		/** Request identity is scoped to one mounted session and invalidated on close/switch. */
		var RequestGeneration = class {
			value = 0;
			next() {
				return ++this.value;
			}
			current(request) {
				return request === this.value;
			}
			invalidate() {
				this.value += 1;
			}
		};
		/** Whether command arguments are one of the plugin's internal, read-only UI queries. */
		function isInternalReadOnlyRollbackArgs(args) {
			return typeof args === "string" && /^--internal\s+(?:state|list|diagnose|rescues|preview\s+[1-9]\d*)$/.test(args.trim());
		}
		/** Whether a command node is an internal, read-only rollback receipt. */
		function isInternalReadOnlyRollbackCommand(node) {
			if (node?.kind !== "command" || node.data?.name !== "rollback") return false;
			return isInternalReadOnlyRollbackArgs(node.data?.args);
		}
		function isRollbackCommand(node) {
			return node?.kind === "command" && node.data?.name === "rollback";
		}
		/** Whether command arguments are a supported read-only query, including user syntax. */
		function isReadOnlyRollbackArgs(args) {
			return typeof args === "string" && /^(?:state|list|diagnose|rescues|preview\s+[1-9]\d*)$/.test(args.trim());
		}
		/** Signature of visible/manual history, excluding only exact internal read receipts. */
		function rollbackRefreshSignature(chat) {
			if (!Array.isArray(chat?.order) || typeof chat?.nodes?.get !== "function") return "unknown";
			const store = chat.nodes;
			return JSON.stringify(chat.order.flatMap((key) => {
				const node = store.get(key);
				if (node?.kind !== "command") return [[
					key,
					node?.kind,
					node?.anchorSeq
				]];
				if (isInternalReadOnlyRollbackCommand(node)) return [];
				const command = node.data;
				const args = typeof command?.args === "string" ? command.args.trim() : null;
				return [[
					key,
					"command",
					command?.name,
					args,
					command?.outcome?.kind,
					command?.outcome?.text
				]];
			}));
		}
		function previewVersionOf(text) {
			const match = typeof text === "string" ? /^版本 (\d+)\s*$/m.exec(text) : null;
			if (match === null) return null;
			const version = Number(match[1]);
			return Number.isSafeInteger(version) && version >= 0 ? version : null;
		}
		//#endregion
		//#region src/client/rollback-client.ts
		/**
		* Rollback plugin, browser half — a per-message "回退" action on the
		* finalized assistant message's IconActions strip.
		*
		* The button rides DSH's official `conversation.chat.assistant-actions` slot
		* (the same surface the Like/Dislike feedback uses), so the placement and
		* life-cycle are framework-managed — the button itself needs no DOM injection and
		* no observer. Clicking opens the affected-files dialog (host RPC through the
		* shipped `commands` Remote) with an irreversible confirm.
		*
		* The DOM pass hides stable node/group identities explicitly revoked by
		* bounded, session-matching Host state. React-owned rows are never deleted.
		* Client-generated read receipts carry an explicit `--internal` marker and are
		* hidden only when their command node matches that marker; user-entered
		* `/rollback list`, `state`, and `preview` commands remain visible.
		*
		* @module dsh-session-rollback-cascade/client/rollback-client
		*/
		/**
		* Required services: slots, the `commands` Remote, and locale. Automatic
		* read-only queries use the same command transport with an explicit
		* `--internal` argument; the presentation pass recognizes only that marker.
		*
		* The conversation node registry is deliberately NOT named here. 0.1.5 moved it
		* to `uiConversation.events` and no longer provides `conversationEvents` at all,
		* and cordis reads a plain array as a REQUIRED set: a name no service ever
		* provides parks this fiber in "pending" forever, so `apply()` never runs and the
		* plugin is invisible with no error anywhere — the exact silence this file keeps
		* having to design against. The registry is therefore acquired dynamically and
		* the result is audited (see `registerMarkerDefinition`, `auditContracts`).
		*
		* `workspaces` used to be named here for the preview dialog's "open in editor"
		* rows. Those rows are a read-out now, so the requirement is gone — and dropping
		* it is the safe direction: one fewer name that a future core could retire and
		* park this fiber on.
		*/
		const inject$2 = [
			"slots",
			"remote",
			"remote.commands",
			"locale"
		];
		/** Bundle revision — always reported once at apply, so a stale cached bundle is
		* identifiable in the console instead of looking like "the fix did nothing". */
		const BUNDLE_REV = 47;
		/**
		* Warn once per key about a condition that makes the UI silently wrong.
		*
		* Deliberately NOT gated by {@link DEBUG}: every call site fires only when the
		* plugin malfunctions (a thrown hide pass, a marker whose state cannot be read),
		* and those failures look exactly like "the plugin did nothing at all" — the
		* most expensive way to learn about a bug. Routine tracing stays behind the flag.
		* @param key - the once-per-key identity of this warning.
		* @param parts - the message and any values worth printing.
		*/
		function warnOnce(key, ...parts) {
			const seen = warnOnce;
			if (seen[key] === true) return;
			seen[key] = true;
			console.warn("[rollback]", ...parts);
		}
		/**
		* Report once per key a broken framework contract — the loud half of
		* {@link warnOnce}, for conditions where the plugin cannot work at all.
		* @param key - the once-per-key identity of this report.
		* @param parts - the message and any values worth printing.
		*/
		function errorOnce(key, ...parts) {
			const seen = errorOnce;
			if (seen[key] === true) return;
			seen[key] = true;
			console.error("[rollback]", ...parts);
		}
		/** Extract a message from an unknown error. */
		function msg(e) {
			if (e !== null && typeof e === "object" && typeof e.message === "string") return e.message;
			return String(e);
		}
		/** Dictionary namespace owned by this plugin. */
		const NS$1 = "rollback";
		const zh$1 = {
			"action.label": "回退到本轮对话发起前",
			"action.running": "本轮还在进行中：暂停或等它结束后才能回退",
			"dialog.title": "回退到本轮对话发起前",
			"dialog.aria": "回退确认",
			"dialog.warning": "此操作不可撤销，将恢复本轮及之后受影响的工作区文件并截断模型上下文。",
			"dialog.conflictWarning": "警告:检测到文件有人为/外部应用修改痕迹，请谨慎回退",
			"dialog.analyzing": "正在分析受影响文件…",
			"dialog.cancel": "取消",
			"dialog.confirm": "确认回退",
			"dialog.busy": "回退中…",
			"tag.restore": "恢复",
			"tag.recover": "找回",
			"tag.delete": "删除",
			"tag.skip": "跳过",
			"hero.title": "已回退到对话发起前",
			"hero.sub": "对话与文件已恢复 · 在下方输入框继续",
			"picker.previous": "回退到上一轮",
			"picker.turn": "第 {turn} 轮",
			"picker.placeholder": "搜索轮次",
			"picker.empty": "当前会话没有可回退的轮次",
			"picker.noResults": "没有匹配的轮次",
			"picker.preview": "选择轮次，预览受影响文件",
			"picker.commands": "rollback 子命令",
			"picker.enterHint": "选择只补全命令；返回输入框后按回车执行",
			"picker.previewBack": "选择预览轮次 · Esc 返回子命令",
			"picker.loadError": "轮次加载失败，请返回后重试",
			"picker.changed": "输入已变化，未补全或执行命令",
			"picker.latest": "回退到最近一轮",
			"picker.list": "查看可回退轮次",
			"picker.state": "查看回退状态",
			"picker.rescues": "查看文件救援点",
			"picker.diagnose": "运行回退诊断",
			"picker.retry": "继续未完成的回退",
			"picker.abort": "尝试中止未完成的回退"
		};
		const en$1 = {
			"action.label": "Roll back to before this turn",
			"action.running": "This turn is still running: pause it or wait for it to finish",
			"dialog.title": "Roll back to before this turn",
			"dialog.aria": "Rollback confirmation",
			"dialog.warning": "This action is irreversible. It will restore workspace files affected by this turn and later, and truncate the model context.",
			"dialog.conflictWarning": "Warning: Files show signs of manual or external application changes. Roll back with caution.",
			"dialog.analyzing": "Analyzing affected files…",
			"dialog.cancel": "Cancel",
			"dialog.confirm": "Roll back",
			"dialog.busy": "Rolling back…",
			"tag.restore": "restore",
			"tag.recover": "recover",
			"tag.delete": "delete",
			"tag.skip": "skip",
			"hero.title": "Rolled back to the start",
			"hero.sub": "Conversation and files restored · continue below",
			"picker.previous": "Roll back the previous turn",
			"picker.turn": "Turn {turn}",
			"picker.placeholder": "Search turns",
			"picker.empty": "No turn in this session can be rolled back",
			"picker.noResults": "No matching turn",
			"picker.preview": "Choose a turn to preview affected files",
			"picker.commands": "rollback subcommands",
			"picker.enterHint": "Selection completes text only; press Enter in the composer to execute",
			"picker.previewBack": "Choose a preview turn · Esc returns to subcommands",
			"picker.loadError": "Unable to load turns; go back and retry",
			"picker.changed": "Draft changed; no command was completed or executed",
			"picker.latest": "Rollback the latest turn",
			"picker.list": "List rollbackable turns",
			"picker.state": "View rollback state",
			"picker.rescues": "View file rescue points",
			"picker.diagnose": "Run rollback diagnostics",
			"picker.retry": "Continue pending rollback",
			"picker.abort": "Attempt to abort pending rollback"
		};
		/** Parse tagged file rows and exact-path conflict metadata from the host preview. */
		function parsePreview(text) {
			if (text === void 0 || text === null) return [];
			const out = [];
			const conflicts = /* @__PURE__ */ new Set();
			for (const line of text.split("\n")) {
				if (line.startsWith("RollbackConflicts: ")) {
					try {
						const paths = JSON.parse(line.slice(19));
						if (Array.isArray(paths) && paths.every((path) => typeof path === "string")) for (const path of paths) conflicts.add(path);
					} catch {}
					continue;
				}
				const m = /^\s*\[(恢复|找回|删除|跳过|restore|recover|delete|skip)\]\s+(.+)$/iu.exec(line);
				if (m === null) continue;
				const raw = m[1].toLowerCase();
				const action = raw === "restore" || raw === "恢复" ? "restore" : raw === "recover" || raw === "找回" ? "recover" : raw === "delete" || raw === "删除" ? "delete" : "skip";
				out.push({
					action,
					path: m[2].trim()
				});
			}
			for (const file of out) if (conflicts.has(file.path)) file.conflict = true;
			return out;
		}
		/** Never log arbitrary error messages: they may contain URLs, names or file data. */
		function attachmentErrorName(error) {
			try {
				const name = error instanceof Error ? error.name : "";
				return [
					"Error",
					"TypeError",
					"RangeError",
					"SyntaxError",
					"AbortError",
					"NetworkError",
					"NotFoundError",
					"NotSupportedError",
					"SecurityError",
					"InvalidStateError",
					"QuotaExceededError",
					"EncodingError"
				].includes(name) ? name : "UnknownError";
			} catch {
				return "UnknownError";
			}
		}
		function reportAttachmentFailure(failure) {
			console.warn("[rollback] attachment failure:", failure);
		}
		/**
		* Rebuild image and ordinary-file attachments of a rolled-back turn.
		* Modern images use imageUrl; files use the public rollback command export.
		* Both create fresh drafts; legacy resolveImage + createDraftImages is image-only.
		* No modern-to-legacy fallback. Preserve attachment order and cancellation
		* guards; skip individual failures without rejecting the successful drafts.
		* `decode` describes Response.blob() for images and strict base64 decoding for files.
		* @param ctx - the plugin's own context.
		* @param sessionId - the session the attachments belong to.
		* @param turn - the initiating turn the Host must authorize.
		* @param images - the rolled-back turn's durable attachments, in order.
		* @param current - whether the restore still owns this session operation.
		* @returns successful draft ids/descriptors and privacy-safe failure records.
		*/
		async function restoreDraftAttachments(ctx, sessionId, turn, images, current = () => true) {
			const conversation = ctx?.get?.("conversation");
			const uiConversation = ctx?.get?.("uiConversation");
			if (conversation !== void 0 && typeof conversation.createDrafts === "function") {
				const allowedFiles = planFileRestores(images, turn);
				const ids = [];
				const descriptors = [];
				const failures = [];
				for (const [index, img] of images.entries()) {
					if (!current()) break;
					let stage = "resolve";
					try {
						let file;
						if (img.kind === "file") {
							if (!allowedFiles.has(index)) throw new RangeError("Invalid or over-budget file reference");
							const response = await extCommand(ctx, sessionId, `/rollback --internal file ${turn} ${img.attachment.attachmentId}`);
							if (!current()) break;
							stage = "decode";
							const { name, decoded } = decodeRestoredFile(response.text, img.attachment.bytes);
							if (!current()) break;
							stage = "file";
							file = new File([decoded], name, { type: "application/octet-stream" });
						} else {
							if (typeof uiConversation?.imageUrl !== "function") throw new TypeError("Image API unavailable");
							const url = await uiConversation.imageUrl(sessionId, img.attachment);
							if (!current()) break;
							stage = "fetch";
							const resp = await fetch(url);
							if (!current()) break;
							stage = "response";
							if (!resp.ok) {
								const failure = {
									index,
									stage,
									api: "modern",
									reason: "http-status",
									status: resp.status
								};
								failures.push(failure);
								reportAttachmentFailure(failure);
								continue;
							}
							stage = "decode";
							const blob = await resp.blob();
							if (!current()) break;
							stage = "file";
							file = new File([blob], img.name || "attachment", { type: blob.type || img.mediaType || "application/octet-stream" });
						}
						if (!current()) break;
						stage = "createDrafts";
						const drafts = conversation.createDrafts(sessionId, [file], false);
						stage = "create-result";
						const id = drafts?.[0]?.id;
						if (typeof id === "string" && id !== "") {
							ids.push(id);
							descriptors.push(drafts[0]);
						} else if (current()) {
							const failure = {
								index,
								stage,
								api: "modern",
								reason: "missing-draft-id"
							};
							failures.push(failure);
							reportAttachmentFailure(failure);
						}
					} catch (error) {
						if (!current()) break;
						const failure = {
							index,
							stage,
							api: "modern",
							reason: "exception",
							errorName: attachmentErrorName(error)
						};
						failures.push(failure);
						reportAttachmentFailure(failure);
					}
				}
				return {
					ids,
					descriptors,
					failures
				};
			}
			if (conversation !== void 0 && typeof conversation.resolveImage === "function" && typeof conversation.createDraftImages === "function") {
				const ids = [];
				const descriptors = [];
				const failures = [];
				for (const [index, img] of images.entries()) {
					if (!current()) break;
					if (img.kind === "file") {
						const failure = {
							index,
							stage: "resolve",
							api: "legacy",
							reason: "unavailable"
						};
						failures.push(failure);
						reportAttachmentFailure(failure);
						continue;
					}
					let stage = "resolve";
					try {
						const url = await conversation.resolveImage(sessionId, img.attachment);
						if (!current()) break;
						stage = "fetch";
						const resp = await fetch(url);
						if (!current()) break;
						stage = "response";
						if (!resp.ok) {
							const failure = {
								index,
								stage,
								api: "legacy",
								reason: "http-status",
								status: resp.status
							};
							failures.push(failure);
							reportAttachmentFailure(failure);
							continue;
						}
						stage = "decode";
						const blob = await resp.blob();
						if (!current()) break;
						stage = "file";
						const file = new File([blob], img.name || "attachment", { type: blob.type || img.mediaType || "application/octet-stream" });
						stage = "createDraftImages";
						const drafts = conversation.createDraftImages([file]);
						stage = "create-result";
						if (drafts !== null && drafts[0] !== void 0 && drafts[0].id !== void 0) {
							ids.push(drafts[0].id);
							descriptors.push(drafts[0]);
						} else if (current()) {
							const failure = {
								index,
								stage,
								api: "legacy",
								reason: "missing-draft-id"
							};
							failures.push(failure);
							reportAttachmentFailure(failure);
						}
					} catch (error) {
						if (!current()) break;
						const failure = {
							index,
							stage,
							api: "legacy",
							reason: "exception",
							errorName: attachmentErrorName(error)
						};
						failures.push(failure);
						reportAttachmentFailure(failure);
					}
				}
				return {
					ids,
					descriptors,
					failures
				};
			}
			warnOnce("restore-images-api", "no attachment-restore API is available: neither conversation.createDrafts + uiConversation.imageUrl (0.1.5) nor conversation.resolveImage + createDraftImages (0.1.1) exists, so the rolled-back turn's attachments cannot be re-attached");
			return {
				ids: [],
				descriptors: [],
				failures: []
			};
		}
		/** A `/rollback` command through the shipped Remote, unwrapping its envelope. */
		function extCommand(ctx, sessionId, line) {
			return ctx.remote.commands.execute(sessionId, line, []).then((r) => {
				if (!r || r.ok === false) throw new Error(r?.error?.message ?? "command failed");
				const exec = r.value;
				if (exec === void 0 || exec === null) throw new Error(`cannot resolve command: ${line}`);
				const result = exec.result;
				if (result.kind === "error") throw new Error(result.text ?? "command failed");
				return { text: result.text };
			});
		}
		const CSS$1 = ".rbk-completion{position:absolute;bottom:100%;left:0;z-index:1400;width:min(680px,90vw);border:1px solid var(--dsw-alias-border-l2);border-radius:var(--dsw-radius-panel,16px);background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-primary);box-shadow:0 12px 40px #0004;padding:8px;}.rbk-completion-columns{display:flex;gap:8px;}.rbk-completion-columns>div{flex:1;min-width:0;max-height:45vh;overflow:auto;}.rbk-completion-heading{padding:8px;font-size:12px;color:var(--dsw-alias-label-secondary);}.rbk-completion-row{display:flex;flex-direction:column;gap:3px;width:100%;text-align:left;padding:8px;border:0;border-radius:var(--dsw-radius-md,10px);background:transparent;color:inherit;cursor:pointer;}.rbk-completion-row:hover,.rbk-completion-row[aria-selected=true]{background:var(--dsw-alias-interactive-bg-hover);}.rbk-completion-row small{color:var(--dsw-alias-label-secondary);}.rbk-act{position:relative;display:inline-flex;align-items:center;justify-content:center;width:28px;height:28px;padding:5px;border:none;border-radius:var(--dsw-radius-sm);background:transparent;color:var(--dsw-alias-label-tertiary);cursor:pointer;}.rbk-act:hover{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-secondary);}.rbk-act:disabled{cursor:default;opacity:.4;}.rbk-act svg{width:17px;height:17px;}.rbk-overlay{position:fixed;inset:0;z-index:1300;display:flex;align-items:center;justify-content:center;background:rgb(0 0 0/.4);backdrop-filter:blur(2px);}.rbk-panel{width:min(460px,calc(100vw - 32px));max-height:70vh;display:flex;flex-direction:column;border-radius:var(--dsw-radius-panel);border:1px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-layer-1);box-shadow:0 16px 48px rgb(0 0 0/.35);color:var(--dsw-alias-label-primary);}.rbk-head{padding:14px 16px 8px;font-size:14px;font-weight:700;}.rbk-warn{padding:0 16px 8px;font-size:12px;color:var(--dsw-alias-label-secondary);}.rbk-list{overflow:hidden auto;padding:2px 8px;flex:1;}.rbk-row{display:flex;align-items:center;gap:8px;width:100%;text-align:left;padding:6px 8px;border-radius:var(--dsw-radius-sm);border:none;background:transparent;color:var(--dsw-alias-label-primary);font-size:12.5px;}.rbk-tag{flex:none;font-size:11px;padding:1px 6px;border-radius:5px;}.rbk-conflict-dot{display:block;box-sizing:border-box;flex:0 0 8px;width:8px;height:8px;min-width:8px;min-height:8px;max-width:8px;max-height:8px;aspect-ratio:1;padding:0;border:0;border-radius:50%;clip-path:circle(50%);background:var(--dsw-static-amber-400);animation:rbk-conflict-blink 2.4s ease-in-out infinite;}@keyframes rbk-conflict-blink{0%,100%{opacity:1}50%{opacity:.3}}@media(prefers-reduced-motion:reduce){.rbk-conflict-dot{animation:none;opacity:1;}}.rbk-conflict-warning{padding:0 16px 12px;font-size:11px;line-height:1.5;color:var(--dsw-alias-state-warn-primary);}.rbk-tag-restore{background:color-mix(in srgb,var(--dsw-alias-state-success-primary, #3fb27f) 22%,transparent);color:var(--dsw-alias-state-success-primary, #3fb27f);}.rbk-tag-recover{background:color-mix(in srgb,var(--dsw-static-blue-500, #3b82f6) 22%,transparent);color:var(--dsw-static-blue-500, #3b82f6);}.rbk-tag-delete{background:color-mix(in srgb,var(--dsw-alias-state-error-primary, #e5484d) 22%,transparent);color:var(--dsw-alias-state-error-primary, #e5484d);}.rbk-tag-skip{background:color-mix(in srgb,var(--dsw-alias-label-secondary) 18%,transparent);color:var(--dsw-alias-label-secondary);}.rbk-path{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;}.rbk-empty{padding:16px;font-size:12.5px;opacity:.65;text-align:center;}.rbk-err{padding:8px 16px;font-size:12px;color:var(--dsw-alias-state-error-primary, #e5484d);}.rbk-foot{display:flex;justify-content:flex-end;gap:8px;padding:12px 16px;border-top:1px solid var(--dsw-alias-border-l2);}.rbk-cancel{padding:5px 12px;border-radius:7px;border:1px solid var(--dsw-alias-border-l2);background:transparent;color:var(--dsw-alias-label-primary);font-size:12.5px;cursor:pointer;}.rbk-cancel:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-secondary);}.rbk-confirm{padding:5px 12px;border-radius:7px;border:none;background:var(--dsw-alias-state-error-primary, #e5484d);color:#fff;font-size:12.5px;cursor:pointer;}.rbk-confirm:hover:not(:disabled){filter:brightness(1.12);}.rbk-confirm:disabled{opacity:.6;cursor:wait;}.rbk-hero{display:flex;flex-direction:column;align-items:center;justify-content:center;gap:8px;min-height:40vh;padding:40px 24px;text-align:center;}.rbk-hero-brand{color:var(--dsw-alias-label-secondary);opacity:.85;}.rbk-hero-brand svg{width:44px;height:auto;}.rbk-hero-title{font-size:16px;font-weight:600;color:var(--dsw-alias-label-primary);}.rbk-hero-sub{font-size:13px;color:var(--dsw-alias-label-tertiary);}";
		/**
		* The curved reply/return arrow (↩) — this plugin's mark, used both on the
		* rollback buttons and as the `/rollback` entry's icon in the command menu.
		*
		* Drawn to the primitives' own convention so it sits beside theirs without
		* reading heavy: a 16-unit viewBox like every `Icon*Outline*` there, and the
		* REGULAR stroke weight they use — `ICON_REGULAR_STROKE = 1`
		* (`dsh-client-ui-primitives/lib/index.js:250`). This plugin drew it at 1.4,
		* which is above even their MEDIUM weight (1.3), and that is why it looked
		* thicker than the buttons it stands next to.
		*
		* The props are theirs too (`{ size, className, strokeWidth }`), so the very
		* same element is what `commandUi.register` accepts as its `icon`.
		* @param props - render props, all optional.
		* @returns the icon element.
		*/
		function RollbackIcon({ size = 16, className, strokeWidth = 1 } = {}) {
			return react.createElement("svg", {
				width: size,
				height: size,
				viewBox: "0 0 16 16",
				fill: "none",
				className,
				strokeWidth,
				"aria-hidden": true
			}, react.createElement("path", {
				d: "M6.6 3.4 3 7l3.6 3.6",
				stroke: "currentColor",
				strokeLinecap: "round",
				strokeLinejoin: "round"
			}), react.createElement("path", {
				d: "M3 7h6.4c2.3 0 4 1.7 4 3.9V13",
				stroke: "currentColor",
				strokeLinecap: "round",
				strokeLinejoin: "round"
			}));
		}
		/** The turn NUMBER from a node's location (object form or bare number). */
		function turnNoOf(loc) {
			const t = loc?.turn;
			const n = t !== null && typeof t === "object" ? t.turn : t;
			return typeof n === "number" && Number.isSafeInteger(n) && n >= 1 ? n : void 0;
		}
		/**
		* The chat slice every read below works on, from whichever route this DSH
		* version publishes it on.
		*
		* 0.1.5 removed `chat` from the session snapshot and instead hands the chat
		* target to every session-scoped slot entry as the session kit hook `useChat`
		* (the standard source `chat` that ui-chat provides). 0.1.1 had no such hook and
		* carried the slice on the snapshot. Preferring the hook keeps 0.1.5 working and
		* the fallback keeps 0.1.1 working — with neither, the caller passes undefined
		* and every read no-ops, so the absence is what {@link auditContracts} and the
		* driver's own check report.
		*
		* The hook is called only when the prop is a function: React forbids a changing
		* hook order, and this prop is fixed for the whole life of a DSH version, so the
		* branch is stable — while calling an absent prop would throw.
		* @param useChat - the session kit hook from props, when this build has one.
		* @param snapshot - the session snapshot, for the 0.1.1 route.
		* @returns the chat snapshot, or undefined when this session has none yet.
		*/
		function useChatOrSnapshot(useChat, snapshot) {
			return (typeof useChat === "function" ? useChat((s) => s) : void 0) ?? snapshot?.chat;
		}
		/**
		* Plain text of the turn-opening user prompt for one turn.
		* @param chat - the chat snapshot slice (see {@link useChatOrSnapshot}).
		* @param turn - the 1-based turn whose opening prompt is wanted.
		*/
		function findUserPrompt(chat, turn) {
			const order = chat?.order;
			const store = chat?.nodes;
			if (!Array.isArray(order) || typeof store?.get !== "function") return "";
			for (const key of order) {
				const node = store.get(key);
				if (node?.kind !== "user" || turnNoOf(node.location) !== turn) continue;
				const content = node?.data?.content;
				if (!Array.isArray(content)) return "";
				return content.filter((b) => b?.type === "text" && typeof b.text === "string").map((b) => b.text).join("");
			}
			return "";
		}
		/**
		* Block census of the LAST user message {@link findUserAttachments} read, for the
		* restore diagnostic. Module state is enough: the diagnostic is read in the same
		* rollback pass that just called that function.
		*/
		let lastAttachmentCensus = null;
		/**
		* Durable attachments of a turn-opening user prompt, for re-attaching to the composer.
		*
		* Images use the image-only imageUrl API; ordinary files use a bounded Host
		* command export keyed by session, turn and durable attachment id. Workspace
		* @path references remain text, not binary attachments.
		* @param chat - the chat snapshot slice (see {@link useChatOrSnapshot}).
		* @param turn - the 1-based turn whose attachments are wanted.
		*/
		function findUserAttachments(chat, turn) {
			const order = chat?.order;
			const store = chat?.nodes;
			if (!Array.isArray(order) || typeof store?.get !== "function") return [];
			for (const key of order) {
				const node = store.get(key);
				if (node?.kind !== "user" || turnNoOf(node.location) !== turn) continue;
				const content = node?.data?.content;
				if (!Array.isArray(content)) return [];
				const kinds = {};
				for (const block of content) {
					const kind = typeof block?.type === "string" ? block.type : "(no type)";
					kinds[kind] = (kinds[kind] ?? 0) + 1;
				}
				lastAttachmentCensus = kinds;
				return content.filter((b) => (b?.type === "image" || b?.type === "file") && b?.attachment).map((b) => ({
					kind: b.type,
					name: b.attachment.name ?? (b.type === "image" ? "image" : "file"),
					mediaType: b.attachment.mediaType ?? (b.type === "image" ? "image/png" : "application/octet-stream"),
					attachment: b.attachment
				}));
			}
			return [];
		}
		/**
		* The turn a finalized assistant `messageId` belongs to, resolved from the chat
		* snapshot. `assistant-actions` fires once per settled turn with its closing
		* message, so this maps the end-of-turn anchor back to its 1-based turn — and an
		* undefined result is what leaves the rollback button permanently disabled, so
		* the chat slice has to come from the right route (see {@link useChatOrSnapshot}).
		* @param chat - the chat snapshot slice.
		* @param messageId - the closing assistant message's durable id.
		* @returns the 1-based turn, or undefined when this build published no chat data.
		*/
		function turnForMessageId(chat, messageId) {
			const order = chat?.order;
			const store = chat?.nodes;
			if (!Array.isArray(order) || typeof store?.get !== "function") return void 0;
			for (const key of order) {
				const node = store.get(key);
				if (node?.kind !== "assistant-step") continue;
				const finalNode = node?.data?.finalNode;
				if (finalNode !== null && finalNode !== void 0 && finalNode.messageId === messageId) {
					const turn = node?.data?.turn;
					return typeof turn === "number" && Number.isSafeInteger(turn) ? turn : turnNoOf(node?.location);
				}
			}
		}
		/**
		* The first shadowed sequence one `replace` surface operation declared.
		*
		* 0.1.5 names the two ends `startSeq`/`endSeq`:
		* `export type SurfaceOp = 'append' | { op: 'replace'; startSeq: SessionSeq; endSeq: SessionSeq }`
		* (`dsh-session/lib/types/types.d.ts:429-433`), and the validator the CLIENT runs
		* on every event it receives demands exactly those three keys
		* (`dsh-session/lib/index.js:262-264`, reached from
		* `dsh-api-session-controller/lib/types/client/session-wire-event.js:40`) — so a
		* replace-shaped event the browser can see always carries `startSeq`, and a
		* reader looking at `start` alone finds nothing on this build. This plugin's own
		* host half still writes the earlier `start`/`end` spelling, so both are read: a
		* marker must never be skipped, and a range must never be guessed from the wrong
		* field.
		* @param op - the event's surface operation, as the log carries it.
		* @returns the shadowed range's first seq, or undefined when unreadable.
		*/
		function surfaceCutOf(op) {
			for (const candidate of [op?.startSeq, op?.start]) if (typeof candidate === "number" && Number.isSafeInteger(candidate) && candidate >= 0) return candidate;
		}
		/** Report once a marker event whose shadowed-range start cannot be read. */
		function reportUnreadableCut(op) {
			if (surfaceCutOf(op) !== void 0) return;
			errorOnce("marker-cut-event", "rollback marker event carries no readable shadowed-range start: neither surfaceOp.startSeq (0.1.5) nor surfaceOp.start (<=0.1.1) is a seq, so its range stays visible", { surfaceOpKeys: op === null || typeof op !== "object" ? String(op) : Object.keys(op).join(",") });
		}
		/** Only known infrastructure is ignored for the cosmetic empty hero; unknown kinds are content. */
		function isUiOnlyNode(node) {
			if (node?.kind === "turn-tail" || node?.kind === "turn-process" || node?.kind === "rollback-marker") return true;
			if (node?.visibility === "hidden" || node?.kind === "system-prompt") return true;
			if (node?.kind === "command" && node.data?.name === "permission") return true;
			if (node?.kind === "context" && Array.isArray(node.data?.content)) return !node.data.content.some((block) => block?.type === "tool-addition" || block?.type === "tool-removal");
			return false;
		}
		/**
		* Whether the transcript is currently emptied by a rollback, as {@link syncHides}
		* last determined.
		*
		* The driver reads this and renders the welcome hero into a host element IT
		* injects into the transcript. The hero used to be revealed by un-hiding the
		* marker node's own seat — which silently produced nothing whenever that seat was
		* missing, or nested inside a container the hide pass had collapsed. Hosting it
		* ourselves removes that dependency entirely.
		*
		* Only a pass that PROVED the emptiness sets it: the log count must be zero AND
		* no content seat may still be visible (see {@link syncHides}), and every
		* fail-closed path clears it. A hero standing over a visible transcript is the
		* one thing this flag must never express.
		*/
		const heroWanted = { visible: false };
		/** Only plugin-owned hiding is reversible; preserve preexisting inline styles. */
		const RBK_HIDDEN_ATTR = "data-rbk-hidden";
		const rollbackHiddenSeats = /* @__PURE__ */ new Map();
		function hideRollbackSeat(el) {
			if (!rollbackHiddenSeats.has(el)) rollbackHiddenSeats.set(el, {
				display: el.style.getPropertyValue("display"),
				priority: el.style.getPropertyPriority("display")
			});
			el.setAttribute(RBK_HIDDEN_ATTR, "");
			el.style.setProperty("display", "none");
		}
		function revealRollbackSeat(el) {
			const previous = rollbackHiddenSeats.get(el);
			if (previous === void 0) return;
			rollbackHiddenSeats.delete(el);
			el.removeAttribute(RBK_HIDDEN_ATTR);
			if (el.style.getPropertyValue("display") !== "none") return;
			if (previous.display === "") el.style.removeProperty("display");
			else el.style.setProperty("display", previous.display, previous.priority);
		}
		function revealAllRollbackSeats() {
			for (const el of [...rollbackHiddenSeats.keys()]) revealRollbackSeat(el);
		}
		let lastCensus = "";
		/** Hide finite revoked seats; missing flow/node membership is never proof of revocation. */
		function syncHides(chat, state) {
			heroWanted.visible = false;
			const store = chat?.nodes;
			const order = chat?.order;
			const internalCommandKeys = new Set(Array.isArray(order) && typeof store?.get === "function" ? order.filter((key) => typeof key === "string" && isInternalReadOnlyRollbackCommand(store.get(key))).map((key) => key) : []);
			const seats = [...document.querySelectorAll("[data-chat-node-key], [data-chat-group-key]")];
			const isInternalSeat = (el) => {
				const identity = seatIdentity(el);
				return identity?.kind === "node" && internalCommandKeys.has(identity.key);
			};
			const isHiddenRollbackCommandSeat = (el) => {
				const identity = seatIdentity(el);
				if (identity?.kind !== "node" || !isRollbackCommand(store?.get?.(identity.key))) return false;
				const args = (store?.get?.(identity.key))?.data?.args;
				return typeof args !== "string" || !isReadOnlyRollbackArgs(args);
			};
			if (state === null) {
				revealAllRollbackSeats();
				for (const el of seats) if (isInternalSeat(el) || isHiddenRollbackCommandSeat(el)) hideRollbackSeat(el);
				return;
			}
			const seqOf = (key) => typeof store?.get === "function" ? store.get(key)?.anchorSeq : void 0;
			const revoked = /* @__PURE__ */ new Set();
			for (const el of seats) if (isInternalSeat(el) || isHiddenRollbackCommandSeat(el) || isRevokedSeat(el, state, seqOf)) {
				revoked.add(el);
				hideRollbackSeat(el);
			} else revealRollbackSeat(el);
			for (const el of [...rollbackHiddenSeats.keys()]) if (!revoked.has(el)) revealRollbackSeat(el);
			if (state.ranges.length > 0 && Array.isArray(order) && typeof store?.get === "function") {
				const noStandingContent = order.every((key) => {
					if (typeof key !== "string") return false;
					const node = store.get(key);
					if (node === void 0 || node === null) return false;
					if (node.kind === "rollback-marker" || isUiOnlyNode(node) || node.visibility === "hidden" || isInternalReadOnlyRollbackCommand(node) || isRollbackCommand(node) && (typeof node.data?.args !== "string" || !isReadOnlyRollbackArgs(node.data.args))) return true;
					const seq = node.anchorSeq;
					return typeof seq === "number" && Number.isSafeInteger(seq) && state.ranges.some((range) => seq >= range.start && seq <= range.end);
				});
				const standingSeat = seats.some((el) => {
					const identity = seatIdentity(el);
					if (identity?.kind === "node" && isUiOnlyNode(store.get(identity.key))) return false;
					return !el.hasAttribute("hidden") && !revoked.has(el) && !el.closest("[data-rbk-hidden]") && el.style.display !== "none";
				});
				heroWanted.visible = noStandingContent && !standingSeat;
			}
			const census = {
				sessionId: state.sessionId,
				version: state.version,
				revokedTurns: state.turns,
				ranges: state.ranges,
				seats: seats.length,
				hidden: revoked.size,
				hero: heroWanted.visible
			};
			const signature = JSON.stringify(census);
			if (signature !== lastCensus) {
				lastCensus = signature;
				console.info("[rollback] bounded hides:", census);
			}
		}
		/**
		* Keep the hero's host element in step with the emptiness `syncHides` reported.
		*
		* The host is a plain element this plugin owns, appended to the transcript, and
		* the driver portals the hero into it. Owning the location is what makes the hero
		* reliable: revealing the marker node's own seat depended on that seat existing
		* and on nothing above it having been collapsed, and a rollback that hid the
		* whole transcript could therefore show nothing at all.
		*
		* This pass can only ever ADD an element (and take it back): it never hides a
		* seat, so a wrong input here cannot blank the transcript. Its one real risk is
		* that the column belongs to React, which knows nothing about a foreign child —
		* so the host is inserted only when the PROVEN empty state asks for it, always as
		* the last child, and it is removed the moment the flag clears (including on
		* driver unmount), which keeps React's own appends below it and the hero last.
		* @param ref - the driver's host slot.
		* @param setOn - React state setter; React bails out when the value is unchanged.
		*/
		function syncHeroHost(ref, setOn) {
			let host = ref.current;
			if (host !== null && !document.body.contains(host)) {
				ref.current = null;
				host = null;
			}
			if (!heroWanted.visible) {
				if (host !== null) {
					host.remove();
					ref.current = null;
				}
				setOn(false);
				return;
			}
			const column = [...document.querySelectorAll("[data-chat-flow=\"\"]")].find((candidate) => candidate.parentElement?.closest("[data-chat-flow=\"\"]") == null);
			if (column === void 0) {
				setOn(false);
				return;
			}
			if (host === null || !column.contains(host)) {
				host?.remove();
				host = document.createElement("div");
				host.setAttribute("data-rbk-hero-host", "true");
				column.appendChild(host);
				ref.current = host;
			} else if (column.lastElementChild !== host) column.appendChild(host);
			setOn(true);
		}
		/** Module-level bridge: the assistant action opens the single dock-hosted dialog. */
		let rollbackDialogBridge = null;
		/** The rollback action rendered on each finalized assistant message's action strip. */
		function RollbackAction({ messageId, useSession, useChat, t }) {
			if (typeof useSession !== "function") {
				warnOnce("action-session", "assistant action lacks useSession");
				return null;
			}
			const snapshot = useSession((s) => s);
			const chat = useChatOrSnapshot(useChat, snapshot);
			const oldest = useRollbackOldest(snapshot?.sessionId);
			const open = snapshot?.running === true;
			const turn = react.useMemo(() => turnForMessageId(chat, messageId), [chat, messageId]);
			const disabled = open || turn === void 0 || turn !== void 0 && oldest !== null && turn < oldest;
			const label = open ? t("action.running") : t("action.label");
			const button = react.createElement("button", {
				type: "button",
				className: "rbk-act",
				"aria-label": label,
				disabled,
				onClick: () => {
					const bridge = rollbackDialogBridge;
					if (!disabled && turn !== void 0 && bridge !== null && bridge.sessionId === snapshot?.sessionId) bridge.open(turn);
				}
			}, react.createElement(RollbackIcon));
			return react.createElement(_deepseek_ai_dsh_client_ui_primitives.Tooltip, {
				label,
				side: "bottom",
				children: button
			});
		}
		/**
		* Routing selector for the turn-footer entry on builds that declare the seat as a
		* CHAIN (0.1.5): a chain entry MUST supply `select` (the framework throws without
		* it), and its non-null result becomes the component's `matched` prop.
		*
		* Returning null whenever the assistant action strip can offer the button keeps the
		* familiar placement and guarantees one button per turn — the footer shows up only
		* where that strip cannot exist (an interrupted turn, which has no closing message).
		* The tail data is read through the location's own reader rather than from the node,
		* because the selector only ever receives the owner props.
		*
		* 0.2.0 declares the same seat as a LIST instead, which has no election at all, so
		* this function is only reachable through {@link registerTurnTailEntry}'s legacy
		* branch; {@link RollbackTurnAction} states the same rule for both routes.
		*/
		function selectFooterAction(owner) {
			const location = owner?.turn;
			const turnNo = turnNoOf(location);
			if (turnNo === void 0) return null;
			if (!footerEntryNeeded(closingOf(location))) return null;
			return { turn: turnNo };
		}
		/**
		* The closing assistant node a turn's footer data carries, read through the
		* location's own reader rather than from the node.
		*
		* Both shapes of failure are answered the same way — with `undefined`, which
		* {@link footerEntryNeeded} treats as "no closing message" — because the caller's
		* choice is fail-open: a button the host may decline is better than a button that
		* silently never appears.
		* @param location - the turn location the footer seat delivers.
		* @returns the closing node, or undefined when it cannot be read.
		*/
		function closingOf(location) {
			try {
				return location?.data?.get?.("turn-tail")?.closing;
			} catch (e) {
				warnOnce("footer-tail-data", "turn footer could not read its tail data", e);
				return;
			}
		}
		/**
		* Register the turn-footer entry under whichever spelling this build's
		* `conversation.chat.turnTail` seat takes.
		*
		* One artifact serves both versions: the modern `list` spelling is tried first,
		* and the legacy `chain` one only when the seat refuses the list form by name
		* (see {@link isTurnTailShapeRejection}). Nothing is recorded by a refused
		* registration, so the retry cannot leave a half-registered entry behind.
		* {@link RollbackTurnAction} re-applies the election itself, so both routes end
		* with the same single button per turn.
		* @param ctx - the plugin's own context.
		* @returns the registration's disposer.
		*/
		function registerTurnTailEntry(ctx) {
			const fields = {
				id: "rollback",
				order: 20,
				locale: NS$1,
				select: selectFooterAction
			};
			let shape = "list";
			for (;;) try {
				return ctx.slots.register(turnTailRegistration(shape, fields), RollbackTurnAction);
			} catch (error) {
				if (!isTurnTailShapeRejection(error)) throw error;
				const next = otherTurnTailShape(shape);
				if (next === "list") throw error;
				shape = next;
			}
		}
		/**
		* The oldest turn the host can still roll back to, published by the driver.
		*
		* `null` means "not known yet" and blocks nothing: guessing a range (say, "the newest
		* turn minus ten") would grey out turns that are perfectly rollback-able, a silent
		* loss of function — the failure mode this plugin keeps having to design against.
		* `Infinity` means the host reported no rollback-able turn at all.
		*/
		let rollbackOldest = null;
		let rollbackRangeSessionId = null;
		const rollbackRangeListeners = /* @__PURE__ */ new Set();
		/** Publish the rollback range to the action components. */
		function publishRollbackOldest(sessionId, oldest) {
			rollbackRangeSessionId = sessionId;
			rollbackOldest = oldest;
			for (const listener of [...rollbackRangeListeners]) try {
				listener();
			} catch (e) {
				warnOnce("range-listener", "a rollback-range listener threw", e);
			}
		}
		/** Read the published rollback range, re-rendering whenever the driver publishes. */
		function useRollbackOldest(sessionId) {
			const [, bump] = react.useState(0);
			react.useEffect(() => {
				const listener = () => {
					bump((n) => n + 1);
				};
				rollbackRangeListeners.add(listener);
				return () => {
					rollbackRangeListeners.delete(listener);
				};
			}, []);
			return sessionId !== void 0 && rollbackRangeSessionId === sessionId ? rollbackOldest : null;
		}
		/**
		* The same rollback action, rendered in the turn FOOTER for turns the assistant
		* action strip cannot serve.
		*
		* There is no in-progress state to handle here: the footer node only exists once its
		* turn ENDED (`tailData` requires a `turn/end` match), so a running turn simply has no
		* footer to render into. The host refuses a rollback while any turn is open, which is
		* the rule that actually has to hold — the button's absence during a run is a
		* consequence of that, not a second mechanism.
		*/
		function RollbackTurnAction({ turn: location, matched, useSession, t }) {
			const snapshot = typeof useSession === "function" ? useSession((s) => s) : void 0;
			const oldest = useRollbackOldest(snapshot?.sessionId);
			if (typeof useSession !== "function") {
				warnOnce("footer-action-session", "turn footer action lacks useSession");
				return null;
			}
			const turnNo = matched?.turn ?? turnNoOf(location);
			if (turnNo === void 0) {
				warnOnce("footer-action-turn", "turn footer action could not resolve its turn", location);
				return null;
			}
			if (!footerEntryNeeded(closingOf(location))) return null;
			const blocked = snapshot?.running === true || oldest !== null && turnNo < oldest;
			const button = react.createElement("button", {
				type: "button",
				className: "rbk-act",
				"aria-label": t("action.label"),
				disabled: blocked,
				onClick: () => {
					const bridge = rollbackDialogBridge;
					if (!blocked && bridge !== null && bridge.sessionId === snapshot?.sessionId) bridge.open(turnNo);
				}
			}, react.createElement(RollbackIcon));
			return react.createElement(_deepseek_ai_dsh_client_ui_primitives.Tooltip, {
				label: t("action.label"),
				side: "bottom",
				children: button
			});
		}
		/**
		* Invisible per-session driver: runs the durable-log side-effect passes (hide
		* explicitly revoked seats) and hosts the single
		* confirmation dialog, opened from the assistant action through the module
		* bridge. Renders nothing into its own dock seat.
		*/
		function RollbackDriver(props) {
			const { sessionId, useSession, useChat, inputActions, restoreAttachments, releaseAttachments, conversation, t } = props;
			if (typeof useSession !== "function") {
				warnOnce("useSession", "props lack useSession", Object.keys({ useSession }));
				return null;
			}
			const propsRef = react.useRef(props);
			propsRef.current = props;
			const chatRef = react.useRef(void 0);
			const ensureRef = react.useRef(() => {});
			const refreshRef = react.useRef(async () => {});
			const scheduleRefreshRef = react.useRef(() => {});
			const stateRef = react.useRef(null);
			const ownerRef = react.useRef(null);
			const previewRequests = react.useRef(new RequestGeneration());
			const executeRequests = react.useRef(new RequestGeneration());
			const busyRef = react.useRef(false);
			const previewVersionRef = react.useRef(null);
			const snapshot = useSession((s) => s);
			const chat = useChatOrSnapshot(useChat, snapshot);
			if (typeof useChat !== "function" && chat === void 0 && snapshot !== void 0) errorOnce("chat-snapshot", "framework contract mismatch: no chat snapshot — neither the session kit hook \"useChat\" nor snapshot.chat is available, so no turn can be resolved and the rollback button will never enable");
			const activeSessionRef = react.useRef(null);
			activeSessionRef.current = snapshot?.sessionId === sessionId ? sessionId : null;
			chatRef.current = chat;
			const isCurrent = (owner) => owner !== null && ownerRef.current === owner && rollbackDialogBridge?.owner === owner && activeSessionRef.current === sessionId;
			const [dialogTurn, setDialogTurn] = react.useState(null);
			const [files, setFiles] = react.useState(null);
			const [error, setError] = react.useState(null);
			const [busy, setBusy] = react.useState(false);
			const [heroOn, setHeroOn] = react.useState(false);
			const heroHostRef = react.useRef(null);
			const openDialog = react.useCallback((turn) => {
				const owner = ownerRef.current;
				if (!isCurrent(owner) || busyRef.current || snapshotRef.current?.running === true || !Number.isSafeInteger(turn) || turn < 1) return false;
				executeRequests.current.invalidate();
				const request = previewRequests.current.next();
				previewVersionRef.current = null;
				setDialogTurn(turn);
				setFiles(null);
				setError(null);
				propsRef.current.preview(turn).then((result) => {
					if (!isCurrent(owner) || !previewRequests.current.current(request)) return;
					if (result.version === null) {
						setError("回退预览缺少有效版本；请更新 Host 后重试。 / Preview has no valid version; update the Host and retry.");
						return;
					}
					previewVersionRef.current = result.version;
					setFiles(result.files);
				}, (e) => {
					if (isCurrent(owner) && previewRequests.current.current(request)) setError(msg(e));
				});
				return true;
			}, [sessionId]);
			const snapshotRef = react.useRef(snapshot);
			snapshotRef.current = snapshot;
			const closeDialog = () => {
				if (busyRef.current) return;
				previewRequests.current.invalidate();
				previewVersionRef.current = null;
				setDialogTurn(null);
				setFiles(null);
				setError(null);
			};
			react.useEffect(() => {
				if (snapshot?.sessionId !== sessionId) return;
				const owner = Symbol(sessionId);
				ownerRef.current = owner;
				rollbackDialogBridge = {
					sessionId,
					owner,
					open: openDialog
				};
				stateRef.current = null;
				busyRef.current = false;
				previewVersionRef.current = null;
				previewRequests.current.invalidate();
				executeRequests.current.invalidate();
				revealAllRollbackSeats();
				heroWanted.visible = false;
				lastCensus = "";
				publishRollbackOldest(sessionId, null);
				setDialogTurn(null);
				setFiles(null);
				setBusy(false);
				setError(null);
				console.info("[rollback] driver mounted:", {
					sessionId,
					rev: BUNDLE_REV
				});
				let raf = 0;
				let refreshTimer;
				const refreshRequests = new RequestGeneration();
				const ensure = () => {
					if (!isCurrent(owner)) return;
					try {
						syncHides(chatRef.current, stateRef.current);
					} catch (error) {
						heroWanted.visible = false;
						revealAllRollbackSeats();
						warnOnce("sync-hides", "syncHides threw; hiding disabled", error);
					}
					try {
						syncHeroHost(heroHostRef, setHeroOn);
					} catch (error) {
						warnOnce("sync-hero", "syncHeroHost threw", error);
					}
				};
				ensureRef.current = () => {
					if (!isCurrent(owner)) return;
					if (raf) cancelAnimationFrame(raf);
					raf = requestAnimationFrame(() => {
						raf = 0;
						ensure();
					});
				};
				const refresh = async () => {
					if (!isCurrent(owner)) return;
					if (refreshTimer !== void 0) {
						clearTimeout(refreshTimer);
						refreshTimer = void 0;
					}
					const request = refreshRequests.next();
					const faces = propsRef.current;
					const [listResult, stateResult] = await Promise.allSettled([faces.list(), faces.state?.() ?? Promise.resolve("")]);
					if (!isCurrent(owner) || !refreshRequests.current(request)) return;
					if (listResult.status === "fulfilled") publishRollbackOldest(sessionId, oldestTurnOf(listResult.value));
					else {
						publishRollbackOldest(sessionId, null);
						warnOnce("rollback-list", "could not refresh the rollback range", listResult.reason);
					}
					stateRef.current = stateResult.status === "fulfilled" ? stateForSession(stateResult.value, sessionId, stateRef.current) : null;
					if (stateResult.status === "rejected") warnOnce("rollback-state", "could not refresh bounded state; hiding disabled", stateResult.reason);
					ensure();
				};
				refreshRef.current = refresh;
				scheduleRefreshRef.current = () => {
					if (!isCurrent(owner)) return;
					if (refreshTimer !== void 0) clearTimeout(refreshTimer);
					refreshTimer = setTimeout(() => {
						refreshTimer = void 0;
						refresh();
					}, 120);
				};
				ensure();
				refresh();
				const obs = new MutationObserver(() => ensureRef.current());
				obs.observe(document.body, {
					childList: true,
					subtree: true,
					attributes: true,
					attributeFilter: [
						"data-chat-node-key",
						"data-chat-group-key",
						"data-chat-turn"
					]
				});
				const onFocus = () => {
					refresh();
				};
				window.addEventListener("focus", onFocus);
				return () => {
					obs.disconnect();
					window.removeEventListener("focus", onFocus);
					if (raf) cancelAnimationFrame(raf);
					if (refreshTimer !== void 0) clearTimeout(refreshTimer);
					refreshRequests.invalidate();
					if (ownerRef.current === owner) {
						ownerRef.current = null;
						previewRequests.current.invalidate();
						executeRequests.current.invalidate();
						busyRef.current = false;
					}
					heroHostRef.current?.remove();
					heroHostRef.current = null;
					if (rollbackDialogBridge?.owner === owner) {
						rollbackDialogBridge = null;
						stateRef.current = null;
						heroWanted.visible = false;
						revealAllRollbackSeats();
						publishRollbackOldest(null, null);
						ensureRef.current = () => {};
						refreshRef.current = async () => {};
						scheduleRefreshRef.current = () => {};
					}
				};
			}, [
				sessionId,
				snapshot?.sessionId,
				openDialog
			]);
			const refreshSignature = react.useMemo(() => rollbackRefreshSignature(chat), [chat]);
			react.useEffect(() => {
				ensureRef.current();
				scheduleRefreshRef.current();
			}, [
				refreshSignature,
				snapshot?.running,
				snapshot?.openState,
				sessionId
			]);
			const confirm = () => {
				const owner = ownerRef.current;
				const version = previewVersionRef.current;
				if (dialogTurn === null || files === null || error !== null || busyRef.current || version === null || !isCurrent(owner) || snapshotRef.current?.running === true) return;
				const request = executeRequests.current.next();
				const turn = dialogTurn;
				const promptBefore = findUserPrompt(chatRef.current, turn);
				const imagesBefore = findUserAttachments(chatRef.current, turn);
				busyRef.current = true;
				setBusy(true);
				setError(null);
				propsRef.current.execute(turn, version).then(async () => {
					if (!isCurrent(owner) || !executeRequests.current.current(request)) return;
					await refreshRef.current();
					if (!isCurrent(owner) || !executeRequests.current.current(request)) return;
					busyRef.current = false;
					setBusy(false);
					previewRequests.current.invalidate();
					previewVersionRef.current = null;
					setDialogTurn(null);
					ensureRef.current();
					if (snapshotRef.current?.running === true) return;
					const prompt = findUserPrompt(chatRef.current, turn) || promptBefore;
					const images = findUserAttachments(chatRef.current, turn);
					const restored = images.length > 0 ? images : imagesBefore;
					if (inputActions !== void 0) {
						inputActions.setDraft(prompt);
						if (inputActions.pruneAttachments !== void 0) inputActions.pruneAttachments([]);
						else if (inputActions.pruneImages !== void 0) inputActions.pruneImages([]);
					}
					if (restored.length > 0 && restoreAttachments !== void 0 && inputActions !== void 0) {
						const add = inputActions.addAttachments !== void 0 ? (ids) => inputActions.addAttachments(ids) : inputActions.addImages !== void 0 ? (ids) => inputActions.addImages(ids) : void 0;
						if (add === void 0) warnOnce("input-add-attachments", "input actions expose neither addAttachments (0.1.5) nor addImages (0.1.1), so the rolled-back images cannot be re-attached");
						else {
							const current = () => isCurrent(owner) && executeRequests.current.current(request) && snapshotRef.current?.running !== true;
							restoreAttachments(turn, restored, current).then((result) => {
								const { ids, descriptors, failures = [] } = result;
								const release = () => {
									try {
										if (typeof conversation?.releaseDraftAttachments === "function") conversation.releaseDraftAttachments(descriptors);
										else releaseAttachments?.(ids);
									} catch (error) {
										reportAttachmentFailure({
											stage: "release",
											api: typeof conversation?.releaseDraftAttachments === "function" ? "descriptors" : "id",
											reason: "exception",
											errorName: attachmentErrorName(error)
										});
									}
								};
								if (!current()) {
									release();
									return;
								}
								console.info("[rollback] attachments:", {
									carried: restored.length,
									rebuilt: ids.length,
									failed: failures.length
								});
								if (ids.length === 0) return;
								let attempts = 0;
								const tryAdd = () => {
									if (!current()) {
										release();
										return;
									}
									let accepted;
									try {
										accepted = add(ids);
									} catch (error) {
										accepted = false;
									}
									if (accepted !== false) {
										if (attempts > 0) console.info("[rollback] attachments accepted after retry:", {
											attempts,
											ids
										});
										return;
									}
									attempts += 1;
									if (attempts < 8) {
										setTimeout(tryAdd, 150);
										return;
									}
									console.warn("[rollback] the composer refused the rebuilt attachments after 8 attempts; releasing them", { ids });
									release();
								};
								tryAdd();
							}, (e) => {
								warnOnce("restore-images", "could not rebuild the composer attachments of the rolled-back turn", { errorName: attachmentErrorName(e) });
							});
						}
					}
					console.info("[rollback] rolled-back turn message:", {
						turn,
						blocks: lastAttachmentCensus ?? "(no user message node found for this turn)",
						restorable: restored.length,
						beforeRead: imagesBefore.length
					});
				}, (e) => {
					if (!isCurrent(owner) || !executeRequests.current.current(request)) return;
					busyRef.current = false;
					previewVersionRef.current = null;
					setBusy(false);
					setError(msg(e));
					refreshRef.current();
				}).catch((e) => {
					if (!isCurrent(owner) || !executeRequests.current.current(request)) return;
					busyRef.current = false;
					setBusy(false);
					setError(msg(e));
					console.error("[rollback] post-apply client restore failed:", e);
				});
			};
			const hero = heroOn && heroHostRef.current !== null ? (0, react_dom.createPortal)(react.createElement(RollbackHero, { t }), heroHostRef.current) : null;
			const dialog = dialogTurn === null ? null : (0, react_dom.createPortal)(react.createElement("div", {
				className: "rbk-overlay",
				onMouseDown: (ev) => {
					if (ev.target === ev.currentTarget) closeDialog();
				}
			}, react.createElement("div", {
				className: "rbk-panel",
				role: "dialog",
				"aria-label": t("dialog.aria")
			}, react.createElement("div", { className: "rbk-head" }, t("dialog.title")), react.createElement("div", { className: "rbk-warn" }, t("dialog.warning")), react.createElement("div", { className: "rbk-list" }, files === null && error === null ? react.createElement("div", { className: "rbk-empty" }, t("dialog.analyzing")) : null, files !== null && files.length > 0 ? files.map((f) => react.createElement("div", {
				key: f.path,
				className: "rbk-row"
			}, f.conflict === true ? react.createElement("span", {
				className: "rbk-conflict-dot",
				role: "img",
				"aria-label": t("dialog.conflictWarning")
			}) : null, react.createElement("span", { className: "rbk-tag rbk-tag-" + f.action }, t("tag." + f.action)), react.createElement("span", { className: "rbk-path" }, f.path))) : null, error !== null ? react.createElement("div", { className: "rbk-err" }, error) : null), react.createElement("div", { className: "rbk-foot" }, react.createElement("button", {
				type: "button",
				className: "rbk-cancel",
				disabled: busy,
				onClick: closeDialog
			}, t("dialog.cancel")), react.createElement("button", {
				type: "button",
				className: "rbk-confirm",
				disabled: busy || files === null || error !== null,
				onClick: confirm
			}, busy ? t("dialog.busy") : t("dialog.confirm"))), files?.some((file) => file.conflict === true) ? react.createElement("div", {
				className: "rbk-conflict-warning",
				role: "status"
			}, t("dialog.conflictWarning")) : null)), document.body);
			if (hero === null && dialog === null) return null;
			return react.createElement(react.Fragment, null, hero, dialog);
		}
		/** The durable rollback checkpoint node, recognized from the event itself. */
		const markerDefinition = {
			kind: "rollback-marker",
			target: "chat",
			match: (event) => {
				const op = event?.surfaceOp;
				if (event?.type === "user/message") {
					const source = event?.data?.source;
					if (!isRollbackMarkerSource(source)) return null;
					if (op === "append" || op === void 0) return {
						id: String(event.seq),
						role: "start"
					};
					if (op?.op !== "replace") return null;
					reportUnreadableCut(op);
					return {
						id: String(event.seq),
						role: "start"
					};
				}
				if (event?.type === "assistant/message" && event?.data?.message?.rollback !== void 0) {
					if (op === void 0 || op === "append" || op?.op !== "replace") return null;
					reportUnreadableCut(op);
					return {
						id: String(event.seq),
						role: "start"
					};
				}
				return null;
			},
			start: (_context, match) => {
				const event = match?.event;
				const seq = typeof event?.seq === "number" && Number.isSafeInteger(event.seq) ? event.seq : 0;
				const op = event?.surfaceOp;
				if (op === "append" || op === void 0) return {
					seq,
					replacedNothing: true
				};
				return {
					seq,
					truncatedFromSeq: surfaceCutOf(op)
				};
			},
			update: (context) => context.state,
			buildViewNode: (context) => {
				if (context.state === void 0) return null;
				const loc = context.start?.location ?? context.matches?.[0]?.location ?? { kind: "unresolved" };
				return {
					key: context.key,
					kind: "rollback-marker",
					id: context.id,
					target: "chat",
					anchorSeq: context.state.seq,
					location: loc,
					visibility: "visible",
					data: context.state
				};
			}
		};
		/**
		* The conversation-node registry this DSH build ships, in preference order.
		*
		* 0.1.5 keeps it on `uiConversation` (`uiConversation.events`, a
		* `ConversationEventRegistry`); 0.1.1 provided the same role as a service of its
		* own, `conversationEvents`. Both are looked up through `ctx.get`, which needs no
		* `inject` entry and returns undefined while the providing fiber is inactive — so
		* this answers "can the registry be used right now", not "does the package
		* exist". Naming either one in `inject` is what must never happen (see the
		* `inject` comment): the other version would park the fiber forever.
		* @param ctx - a context able to resolve services.
		* @returns the registry, or undefined when neither route is available.
		*/
		function eventRegistryOf(ctx) {
			const modern = ctx?.get?.("uiConversation")?.events;
			if (modern !== void 0 && typeof modern.register === "function") return modern;
			const legacy = ctx?.get?.("conversationEvents");
			if (legacy !== void 0 && typeof legacy.register === "function") return legacy;
		}
		/** Whether the marker Definition is registered, and for which plugin context. */
		let markerRegistered = false;
		let markerOwner = null;
		/**
		* Register the marker Definition on whichever registry this build ships.
		*
		* Exactly once per plugin context: `register` THROWS when the kind is already
		* taken, and both registries could exist in one future composition, so the two
		* waits in `apply()` must not race into a duplicate. A different (new) plugin
		* context re-attempts the registration instead of trusting the flag, because a
		* registration belongs to the fiber that made it — a re-run whose anchor silently
		* vanished is precisely the failure mode this file exists to prevent, and a
		* still-live Definition turns the second attempt into the reported duplicate
		* rather than into two markers.
		*
		* The registry owns the registration's lifetime through the CALLER's context
		* (cordis rebinds the service to the caller), so passing the plugin's own `ctx`
		* — never an injected child's — ties the marker to this plugin and not to a
		* transient dependency wait.
		* @param ctx - the plugin's own context.
		* @returns whether a registry was found (and now carries the Definition).
		*/
		function registerMarkerDefinition(ctx) {
			if (markerRegistered && markerOwner === ctx) return true;
			const registry = eventRegistryOf(ctx);
			if (registry === void 0) return false;
			try {
				registry.register(markerDefinition);
			} catch (error) {
				warnOnce("marker-dup", "rollback marker Definition is already registered on this registry", msg(error));
			}
			markerRegistered = true;
			markerOwner = ctx;
			return true;
		}
		/**
		* Whether the session kit declares the 0.1.5 `chat` hook (delivered to entries as
		* the `useChat` prop).
		*
		* It is read from the live session-standard roster — the very object the renderer
		* turns into props — rather than guessed from a version number. The roster lists
		* every DECLARED hook even while no Session is selected, so the answer is about
		* the composition, not about the current conversation.
		* @param ctx - a context able to resolve services.
		* @returns true/false when the roster is readable, undefined when this build has
		* no readable roster (the audit then stays silent instead of guessing).
		*/
		function chatHookDeclared(ctx) {
			const hooks = ctx?.get?.("uiSession")?.adapter?.current?.getSnapshot?.()?.hooks;
			if (hooks === null || typeof hooks !== "object") return void 0;
			return Object.prototype.hasOwnProperty.call(hooks, "chat");
		}
		/**
		* How long the start-up audit keeps re-checking before it reports (ms), and how
		* often it looks in that window. The wait exists because a MISSING seam and a
		* NOT-YET-MOUNTED one are indistinguishable at boot: our bundle may be applied
		* before the plugin that ships the seam (nothing makes ui-chat load first), so a
		* single early check would name a healthy composition as broken. A seam that is
		* still absent after this window is a real mismatch for this page load.
		*/
		const AUDIT_WINDOW_MS = 8e3;
		const AUDIT_INTERVAL_MS = 500;
		/**
		* The framework seams this bundle needs and cannot find right now, by name.
		*
		* The chat hook is audited only where the modern registry route is in play,
		* because that is by definition the route that moved chat off the session
		* snapshot: on the legacy route `snapshot.chat` is the expected source, so a
		* roster without a `chat` hook proves nothing there.
		* @param ctx - the plugin's own context.
		* @returns one message per missing seam, empty when both are present.
		*/
		function missingContracts(ctx) {
			const missing = [];
			if (!markerRegistered) missing.push("conversation-node registry — neither ctx.get(\"uiConversation\").events nor ctx.get(\"conversationEvents\") is available, so the rollback marker cannot be anchored");
			if (ctx?.get?.("uiConversation")?.events !== void 0 && chatHookDeclared(ctx) === false) missing.push("chat snapshot hook — the session kit declares no \"chat\" hook, so no useChat prop reaches the entries and 0.1.5 has no snapshot.chat to fall back to");
			return missing;
		}
		/**
		* Start-up audit of the two framework seams this bundle cannot work without,
		* reported LOUDLY and by name.
		*
		* Written for the failure this port hit: the browser half loaded, `apply()` never
		* ran because a service it named no longer existed, and a plugin that renders
		* nothing is indistinguishable from a plugin that was never installed. "It does
		* nothing" is not a diagnosis, so each seam is named individually — and only
		* after {@link AUDIT_WINDOW_MS} of re-checking, so a seam that merely arrives
		* late is never reported. The driver reports the chat half again per session,
		* where the props make it directly observable.
		* @param ctx - the plugin's own context.
		*/
		function auditContracts(ctx) {
			const deadline = Date.now() + AUDIT_WINDOW_MS;
			const check = () => {
				const missing = missingContracts(ctx);
				if (missing.length === 0) return;
				if (Date.now() < deadline) {
					setTimeout(check, AUDIT_INTERVAL_MS);
					return;
				}
				errorOnce("contracts", "framework contract mismatch: " + missing.join("; ") + " — still missing 8s after the client applied");
			};
			if (typeof setTimeout === "function") setTimeout(check, 0);
			else check();
		}
		/** The marker node's view: nothing at all.
		*
		* It exists as the durable anchor `syncHides` reads the replaced range from — a
		* range that a `replace` marker states and an `append` marker states as empty
		* (nothing was left to replace) — and a rollback must leave no trace in the
		* transcript: no divider, no notice. The welcome hero is NOT rendered here,
		* because a node's seat can be missing or sit inside a container the hide pass
		* collapsed, which would swallow the hero silently; the driver hosts it instead
		* (see {@link RollbackHero}). */
		function RollbackMarkerView() {
			return null;
		}
		/** The welcome page a rollback shows once the transcript is empty.
		*
		* Rendered by {@link RollbackDriver} into a host element it injects into the
		* transcript, so its visibility never depends on any node's seat. */
		function RollbackHero({ t }) {
			return react.createElement("div", {
				className: "rbk-hero",
				role: "status",
				"data-rbk-hero": "true"
			}, react.createElement("div", { className: "rbk-hero-brand" }, react.createElement(_deepseek_ai_dsh_client_ui_primitives.FishLogo, { size: 44 })), react.createElement("div", { className: "rbk-hero-title" }, t("hero.title")), react.createElement("div", { className: "rbk-hero-sub" }, t("hero.sub")));
		}
		/** Client plugin body: stylesheet, dictionaries, the assistant action, and the driver. */
		/** Turn number encoded in a picker option id (`turn-12`, or `previous-12` for the head). */
		function pickerTurnOf(id) {
			const m = typeof id === "string" ? /^(?:turn|previous)-(\d+)$/.exec(id) : null;
			if (m === null) return NaN;
			const turn = Number(m[1]);
			return Number.isSafeInteger(turn) && turn >= 1 ? turn : NaN;
		}
		/**
		* The `/rollback` turn picker, and the two menu rows that reach it.
		*
		* Picking an entry inserts NOTHING into the composer — the menu consumes the token
		* and the shell is the framework's own component — so this is the whole interaction:
		* open, choose a turn, done. That is why the host command no longer advertises a
		* spelling to copy.
		*
		* It takes TWO registrations because the framework splits what a row may carry:
		*
		* - `decorate` hangs the popup on the HOST command. A host row can never carry an
		*   icon or localized copy (the catalog hands the client its name and its one
		*   description, and the localized faces are a table inside `dsh-client-ui-commands`
		*   that third parties cannot extend) — so this is what makes picking `rollback`
		*   open the picker.
		* - `register` adds the Chinese row. A client contribution is the only kind of row
		*   that can carry `icon`/`label`/`description`, and it may NOT share a name with a
		*   host command: that check throws while the menu is being built and takes the whole
		*   command group down with it. So `回退` is registered as its own row rather than as
		*   a second spelling on the host's, and only while the interface is Chinese — an
		*   English interface has the `rollback` row for exactly this.
		*
		* The replacement for a Remote call: a profile-loaded host half cannot import a core
		* package at runtime (measured — the entry fails to import), so the client reaches
		* this plugin's host half through the shipped `commands` Remote, and the host command
		* therefore has to keep existing under a name of its own.
		* @param ctx - the plugin's client context.
		* @param t - the plugin's translator, already bound to {@link NS}.
		*/
		function registerRollbackCommand(ctx, t) {
			const sessionIdOf = (session) => typeof session?.sessionId === "string" ? session.sessionId : void 0;
			const pickerRequests = new RequestGeneration();
			const optionsOf = async (session) => {
				const sessionId = sessionIdOf(session);
				const bridge = rollbackDialogBridge;
				if (sessionId === void 0 || bridge === null || bridge.sessionId !== sessionId) return [];
				const request = pickerRequests.next();
				const readLine = (line) => "/rollback --internal " + line;
				const text = (await extCommand(ctx, sessionId, readLine("list"))).text ?? "";
				if (!pickerRequests.current(request) || rollbackDialogBridge?.owner !== bridge.owner || sessionIdOf(session) !== sessionId) return [];
				const turns = turnsOf(text) ?? [];
				const newest = turns[turns.length - 1];
				const rows = [];
				if (newest !== void 0) rows.push({
					id: `previous-${newest}`,
					label: t("picker.previous")
				});
				for (let i = turns.length - 1; i >= 0; i -= 1) {
					const turn = turns[i];
					rows.push({
						id: `turn-${turn}`,
						label: t("picker.turn", { turn })
					});
				}
				return rows;
			};
			const ui = {
				kind: "popupSelect",
				searchMode: "substring",
				searchLabels: () => ({
					placeholder: t("picker.placeholder"),
					empty: t("picker.empty"),
					noResults: t("picker.noResults")
				}),
				options: optionsOf,
				onSelect: async (option, session) => {
					const sessionId = sessionIdOf(session);
					if (sessionId === void 0) return;
					const turn = pickerTurnOf(option?.id);
					if (Number.isNaN(turn)) return;
					const bridge = rollbackDialogBridge;
					if (bridge === null || bridge.sessionId !== sessionId || !bridge.open(turn)) throw new Error("当前会话没有可用的回退确认对话框。 / No available rollback confirmation dialog for this session.");
				}
			};
			ctx.inject(["commandUi"], (scope) => {
				const commandUi = scope.get?.("commandUi") ?? scope.commandUi;
				if (commandUi === void 0 || typeof commandUi.decorate !== "function") {
					errorOnce("command-ui", "the command menu is unavailable: no commandUi service, so /rollback offers no turn picker");
					return;
				}
				scope.effect(() => commandUi.decorate({
					name: "rollback",
					available: () => true,
					ui
				}), "rollback: /rollback turn picker");
			});
		}
		function applyRollback(ctx) {
			console.info("[rollback] client bundle rev", BUNDLE_REV);
			ctx.effect(() => {
				const style = document.createElement("style");
				style.dataset.plugin = "rollback";
				style.textContent = CSS$1;
				document.head.appendChild(style);
				return () => style.remove();
			});
			ctx.effect(() => ctx.locale.register(NS$1, {
				zh: zh$1,
				en: en$1
			}), "rollback: dictionaries");
			if (typeof ctx.locale?.bind === "function") registerRollbackCommand(ctx, ctx.locale.bind(NS$1));
			else errorOnce("locale-bind", "no locale.bind, so the /rollback menu entry and its turn picker are not registered");
			if (!registerMarkerDefinition(ctx) && typeof ctx.inject === "function") {
				ctx.inject(["uiConversation"], () => {
					registerMarkerDefinition(ctx);
				});
				ctx.inject(["conversationEvents"], () => {
					registerMarkerDefinition(ctx);
				});
			}
			auditContracts(ctx);
			ctx.slots.inject("conversation.chat.node", () => ctx.slots.register({
				name: "conversation.chat.node",
				key: "rollback-marker",
				locale: NS$1
			}, RollbackMarkerView));
			ctx.slots.inject("conversation.chat.assistant-actions", () => ctx.slots.register({
				name: "conversation.chat.assistant-actions",
				id: "rollback",
				order: 20,
				locale: NS$1
			}, RollbackAction));
			ctx.slots.inject("conversation.chat.turnTail", () => {
				try {
					const dispose = registerTurnTailEntry(ctx);
					console.info("[rollback] turn-footer action registered (rev 47)");
					return dispose;
				} catch (error) {
					console.error("[rollback] turn-footer action registration FAILED — interrupted turns will have no rollback button", error);
					return () => {};
				}
			});
			ctx.slots.inject("conversation.input.overlay", () => ctx.slots.register({
				name: "conversation.input.overlay",
				id: "rollback-completion",
				order: 10,
				locale: NS$1,
				inject: (sessionId) => ({
					sessionId,
					list: async () => (await extCommand(ctx, sessionId, "/rollback --internal list")).text ?? ""
				})
			}, RollbackCommandMenu));
			ctx.slots.inject("conversation.input.dock", () => {
				const dispose = ctx.slots.register({
					name: "conversation.input.dock",
					id: "rollback-driver",
					locale: NS$1,
					inject: (sessionId) => ({
						sessionId,
						preview: async (turn) => {
							const r = await extCommand(ctx, sessionId, "/rollback --internal preview " + turn);
							return {
								files: parsePreview(r.text),
								version: previewVersionOf(r.text)
							};
						},
						execute: async (turn, version) => {
							await extCommand(ctx, sessionId, "/rollback --apply " + turn + " " + version);
						},
						list: async () => (await extCommand(ctx, sessionId, "/rollback --internal list")).text ?? "",
						state: async () => (await extCommand(ctx, sessionId, "/rollback --internal state")).text ?? "",
						restoreAttachments: (turn, images, current) => restoreDraftAttachments(ctx, sessionId, turn, images, current),
						conversation: { releaseDraftAttachments: ctx.get?.("conversation")?.releaseDraftAttachments?.bind(ctx.get("conversation")) },
						releaseAttachments: (ids) => {
							const conversation = ctx.get?.("conversation");
							if (typeof conversation?.releaseDraftAttachment !== "function") {
								if (ids.length > 0) reportAttachmentFailure({
									stage: "release",
									api: "id",
									reason: "unavailable"
								});
								return;
							}
							for (const [index, id] of ids.entries()) try {
								conversation.releaseDraftAttachment(id);
							} catch (error) {
								reportAttachmentFailure({
									index,
									stage: "release",
									api: "id",
									reason: "exception",
									errorName: attachmentErrorName(error)
								});
							}
						}
					})
				}, RollbackDriver);
				return () => dispose();
			});
		}
		//#endregion
		//#region src/client/session-delete-client.ts
		/**
		* Session-delete-cascade, browser half.
		*
		* Contributes one action to the Session context menu (`ctx.contextMenus.register`,
		* the "..." menu beside every session) plus one `shell.overlay` entry that shows the
		* confirmation dialog. Selecting the action opens the dialog; confirming calls the
		* Host's delete route and then refreshes the Session projection so the rows
		* disappear everywhere.
		*
		* Two deliberate constraints, both inherited from the standalone package this
		* module came from:
		*
		*  - **No Harness Client package is imported as a module.** A throwing component
		*    blanks the whole slot entry, and the few controls needed here are inlined
		*    with the same markup, behavior and `--dsw-alias-*` tokens the host uses.
		*  - **This half performs no storage I/O.** The Host owns the durable log, the
		*    projection cache, the search index, the workspace accounting and the
		*    rollback stores; it is the only place that can remove them consistently.
		*
		* @module dsh-session-rollback-cascade/client/session-delete-client
		*/
		/** Dictionary namespace owned by this plugin. */
		const NS = "session-delete";
		/**
		* The route the Host half registers on the Connection. Both halves hard-code
		* it rather than importing a shared module: the client bundle resolves from
		* a different module table than the Host half, and one literal is cheaper
		* than a build step that would have to inline it.
		*/
		const DELETE_PATH = "/api/session-delete.delete";
		/** Scoped class names, prefixed so they cannot collide with host styles. */
		const CLS = {
			root: "dsd-root",
			mask: "dsd-mask",
			dialog: "dsd-dialog",
			header: "dsd-header",
			title: "dsd-title",
			close: "dsd-close",
			description: "dsd-description",
			body: "dsd-body",
			footer: "dsd-footer",
			button: "dsd-button",
			buttonOutline: "dsd-button-outline",
			note: "dsd-note",
			lineage: "dsd-lineage",
			lineageList: "dsd-lineage-list",
			status: "dsd-status",
			error: "dsd-error",
			toast: "dsd-toast",
			toastIcon: "dsd-toast-icon",
			toastText: "dsd-toast-text"
		};
		const CSS = [
			".dsd-root{pointer-events:auto;position:fixed;inset:0;z-index:1000;display:flex;align-items:center;justify-content:center;padding:max(24px,var(--dsh-frame-overlay-top,24px)) 24px}",
			".dsd-mask{position:absolute;inset:var(--dsh-frame-chrome-top,0px) 0 0;backdrop-filter:var(--dsw-mask-blur)}",
			".dsd-mask::after{content:\"\";position:absolute;inset:0;background:var(--dsw-alias-bg-mask-1)}",
			".dsd-dialog{box-sizing:border-box;position:relative;z-index:1;display:flex;flex-direction:column;gap:20px;width:min(440px,100%);max-height:100%;padding:0 0 24px;overflow:hidden;border:0;border-radius:var(--dsw-radius-panel);background:var(--dsw-alias-bg-layer-2);box-shadow:var(--dsw-elevation-prominent)}",
			".dsd-dialog:focus{outline:none}",
			".dsd-header{display:flex;align-items:center;justify-content:space-between;gap:8px;padding:22px 14px 12px 24px}",
			".dsd-title{margin:0;font-size:16px;line-height:24px;font-weight:500;color:var(--dsw-alias-label-primary)}",
			".dsd-close{flex:none;display:inline-flex;align-items:center;justify-content:center;width:28px;height:28px;border:none;border-radius:var(--dsw-radius-sm);background:transparent;cursor:pointer;color:var(--dsw-alias-label-secondary)}",
			".dsd-close:hover{background:var(--dsw-alias-interactive-bg-hover)}",
			".dsd-description{margin:0;padding:0 24px;font-size:14px;line-height:22px;color:var(--dsw-alias-label-primary)}",
			".dsd-body{display:flex;flex-direction:column;gap:12px;min-width:0;overflow-y:auto;margin-top:20px;padding:0 24px}",
			".dsd-footer{display:flex;align-items:center;justify-content:flex-end;gap:8px;padding:0 24px}",
			".dsd-button{box-sizing:border-box;display:inline-flex;align-items:center;justify-content:center;gap:4px;height:36px;padding:0 14px;border:none;border-radius:var(--dsw-radius-md);cursor:pointer;font-size:14px;line-height:22px;color:var(--dsw-alias-label-primary);background:transparent}",
			".dsd-button:disabled{cursor:not-allowed;opacity:.4}",
			".dsd-button-outline{border:.5px solid var(--dsw-alias-border-l3);background:transparent}",
			".dsd-button-outline:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover)}",
			".dsd-note{font-size:13px;line-height:20px;color:var(--dsw-alias-label-secondary)}",
			".dsd-lineage{display:flex;flex-direction:column;gap:6px;padding:10px 12px;border-radius:var(--dsw-radius-md);border:.5px solid var(--dsw-alias-border-l2)}",
			".dsd-lineage-list{margin:0;padding-inline-start:18px;max-height:170px;overflow-y:auto;font-size:13px;line-height:20px;color:var(--dsw-alias-label-primary)}",
			".dsd-status{font-size:13px;line-height:20px;color:var(--dsw-alias-label-secondary)}",
			".dsd-error{font-size:13px;line-height:20px;color:var(--dsw-alias-state-error-primary)}",
			".dsd-toast{position:fixed;top:40px;left:50%;z-index:1100;pointer-events:none;display:flex;align-items:center;gap:10px;width:max-content;max-width:min(640px,calc(100vw - 48px));padding:12px 16px;border-radius:var(--dsw-radius-lg);background:var(--dsw-alias-toast-bg);color:var(--dsw-alias-toast-label);font-size:14px;line-height:22px;box-shadow:var(--dsw-shadow-lv3);transform:translateX(-50%)}",
			".dsd-toast-icon{display:grid;place-items:center;flex:none;color:var(--dsw-alias-state-success-primary)}",
			".dsd-toast-icon svg{width:16px;height:16px}",
			".dsd-toast-text{min-width:0}"
		].join("");
		/** Inject the stylesheet once per document, tagged so HMR can replace it. */
		function ensureStyles() {
			if (typeof document === "undefined") return;
			const tagId = "dsh-session-delete-cascade/session-delete.css";
			const selector = "style[data-plugin-css=" + JSON.stringify(tagId) + "]";
			if (document.querySelector(selector) !== null) return;
			const tag = document.createElement("style");
			tag.dataset.pluginCss = tagId;
			tag.textContent = CSS;
			document.head.append(tag);
		}
		const zh = {
			"menu.delete": "删除会话",
			"confirm.title": "删除会话",
			"confirm.desc": "将永久删除会话「{title}」及其全部对话记录、缓存的投影、搜索索引条目与工作区记账。此操作无法撤销。",
			"confirm.retention": "删除后，该会话的历史记录、摘要缓存、全文索引与工作区记账都会被移除，且无法恢复。",
			"confirm.lineage": "该会话有 {count} 个子会话，将一并删除：",
			"confirm.action": "删除",
			"close": "关闭",
			"cancel": "取消",
			"error.rollbackSelf": "「{title}」还有未完成的回退事务，请先执行 /rollback retry 或 /rollback abort。",
			"error.rollbackDescendant": "「{title}」的子会话还有未完成的回退事务，请先处理后再删除。",
			"confirm.pending": "正在删除会话…",
			"notice.deleted": "会话已删除",
			"notice.deletedMany": "已删除会话及 {count} 个子会话",
			"notice.deleteFailed": "删除会话失败",
			"error.activeSelf": "「{title}」还有任务在运行，请先停止后再删除。",
			"error.activeDescendant": "「{title}」的子会话还有任务在运行，请先停止后再删除。",
			"error.notFound": "找不到会话「{title}」，它可能已经被删除。",
			"error.badRequest": "请求被拒绝：插件与桌面端版本可能不匹配，请更新插件后重试。",
			"error.unsupported": "当前桌面端版本不支持删除会话，请升级 App 后重试。",
			"error.deleteFailed": "删除失败：{message}",
			"error.http": "删除失败：服务返回 HTTP {status}。"
		};
		const en = {
			"menu.delete": "Delete session",
			"confirm.title": "Delete session",
			"confirm.desc": "This permanently deletes the session \"{title}\" together with its conversation history, cached projections, search-index entries and workspace accounting. This cannot be undone.",
			"confirm.retention": "After deleting, this session's history, summary cache, full-text index and workspace accounting are all removed and cannot be recovered.",
			"confirm.lineage": "This session has {count} sub-session(s) that will be deleted with it:",
			"confirm.action": "Delete",
			"close": "Close",
			"cancel": "Cancel",
			"error.rollbackSelf": "\"{title}\" still owes a rollback. Run /rollback retry or /rollback abort first.",
			"error.rollbackDescendant": "A sub-session of \"{title}\" still owes a rollback. Clear it, then delete.",
			"confirm.pending": "Deleting session…",
			"notice.deleted": "Session deleted",
			"notice.deletedMany": "Deleted the session and {count} sub-session(s)",
			"notice.deleteFailed": "Failed to delete session",
			"error.activeSelf": "\"{title}\" still has work running. Stop it, then delete.",
			"error.activeDescendant": "A sub-session of \"{title}\" still has work running. Stop it, then delete.",
			"error.notFound": "Session \"{title}\" was not found; it may already be deleted.",
			"error.badRequest": "The request was rejected: the plugin and the desktop app may be mismatched. Update the plugin and try again.",
			"error.unsupported": "This desktop build does not support session deletion; update the app and try again.",
			"error.deleteFailed": "Delete failed: {message}",
			"error.http": "Delete failed: the service answered HTTP {status}."
		};
		/**
		* A tiny observable request store: the menu row sets a pending request, the
		* overlay renders one dialog per request, and settling clears it.
		*/
		function createRequestStore() {
			let current = null;
			let seq = 0;
			const listeners = /* @__PURE__ */ new Set();
			const emit = () => {
				for (const listener of [...listeners]) listener();
			};
			return {
				getSnapshot: () => current,
				subscribe(listener) {
					listeners.add(listener);
					return () => {
						listeners.delete(listener);
					};
				},
				set(request) {
					current = request === null ? null : {
						...request,
						seq: ++seq
					};
					emit();
				}
			};
		}
		/**
		* A stroked trash glyph, matching the host's icon weight and box. The
		* overlay passes each action's `icon` metadata as props; only `size` is used
		* here, and it defaults to the 14px the menu rows use.
		*/
		function TrashIcon({ size = 14 } = {}) {
			return (0, react.createElement)("svg", {
				viewBox: "0 0 24 24",
				width: size,
				height: size,
				fill: "none",
				stroke: "currentColor",
				strokeWidth: 1.6,
				strokeLinecap: "round",
				strokeLinejoin: "round",
				"aria-hidden": true
			}, (0, react.createElement)("path", { d: "M4 7h16" }), (0, react.createElement)("path", { d: "M10 11v6" }), (0, react.createElement)("path", { d: "M14 11v6" }), (0, react.createElement)("path", { d: "M6 7l1 12a2 2 0 0 0 2 2h6a2 2 0 0 0 2-2l1-12" }), (0, react.createElement)("path", { d: "M9 7V5a2 2 0 0 1 2-2h2a2 2 0 0 1 2 2v2" }));
		}
		/** A 14px stroked close glyph. */
		function CloseIcon() {
			return (0, react.createElement)("svg", {
				viewBox: "0 0 24 24",
				width: 14,
				height: 14,
				fill: "none",
				stroke: "currentColor",
				strokeWidth: 1.6,
				strokeLinecap: "round",
				"aria-hidden": true
			}, (0, react.createElement)("path", { d: "M6 6l12 12" }), (0, react.createElement)("path", { d: "M18 6L6 18" }));
		}
		/** A 16px check circle for the success toast. */
		function CheckIcon() {
			return (0, react.createElement)("svg", {
				viewBox: "0 0 24 24",
				width: 16,
				height: 16,
				fill: "none",
				stroke: "currentColor",
				strokeWidth: 1.8,
				strokeLinecap: "round",
				strokeLinejoin: "round",
				"aria-hidden": true
			}, (0, react.createElement)("circle", {
				cx: 12,
				cy: 12,
				r: 9
			}), (0, react.createElement)("path", { d: "M8.5 12.5l2.5 2.5 4.5-5" }));
		}
		/**
		* The inlined modal: portal, mask click-to-close, Escape-to-close, focus
		* entry and return, and Tab containment — the behaviors a user relies on.
		*/
		function ConfirmModal({ title, closeLabel, description, footer, onClose, children }) {
			const dialog = react.useRef(null);
			const restoreTo = react.useRef(null);
			const closeRef = react.useRef(onClose);
			closeRef.current = onClose;
			react.useEffect(() => {
				const element = dialog.current;
				if (element === null) return void 0;
				restoreTo.current = document.activeElement;
				const focusable = "button:not(:disabled), input:not(:disabled), textarea:not(:disabled), select:not(:disabled), a[href], [tabindex=\"0\"]";
				const initial = element.querySelector("[data-modal-autofocus]") ?? element;
				if (typeof initial.focus === "function") initial.focus({ preventScroll: true });
				const onKeyDown = (event) => {
					if (event.key === "Escape") {
						event.preventDefault();
						closeRef.current();
						return;
					}
					if (event.key !== "Tab") return;
					const items = [...element.querySelectorAll(focusable)];
					if (items.length === 0) return;
					const first = items[0];
					const last = items[items.length - 1];
					if (event.shiftKey && document.activeElement === first) {
						event.preventDefault();
						last.focus();
					} else if (!event.shiftKey && document.activeElement === last) {
						event.preventDefault();
						first.focus();
					}
				};
				element.addEventListener("keydown", onKeyDown);
				return () => {
					element.removeEventListener("keydown", onKeyDown);
					const previous = restoreTo.current;
					if (previous !== null && typeof previous.focus === "function") previous.focus({ preventScroll: true });
				};
			}, []);
			if (typeof document === "undefined") return null;
			return (0, react_dom.createPortal)((0, react.createElement)("div", {
				className: CLS.root,
				role: "presentation",
				"data-window-drag-exclude": true
			}, (0, react.createElement)("div", {
				className: CLS.mask,
				"aria-hidden": true,
				onClick: onClose
			}), (0, react.createElement)("div", {
				ref: dialog,
				tabIndex: -1,
				className: CLS.dialog,
				role: "dialog",
				"aria-modal": "true",
				"aria-label": title
			}, (0, react.createElement)("div", null, (0, react.createElement)("div", { className: CLS.header }, (0, react.createElement)("h2", { className: CLS.title }, title), (0, react.createElement)("button", {
				type: "button",
				className: CLS.close,
				"aria-label": closeLabel,
				onClick: onClose
			}, (0, react.createElement)(CloseIcon))), description !== void 0 && description !== "" ? (0, react.createElement)("p", { className: CLS.description }, description) : null, (0, react.createElement)("div", { className: CLS.body }, children)), (0, react.createElement)("div", { className: CLS.footer }, footer))), document.body);
		}
		/** One request's dialog: in-flight and error state die with it. */
		function DeleteConfirmForm({ request, deleteSession, onSettle, t }) {
			const [deleting, setDeleting] = react.useState(false);
			const [error, setError] = react.useState(null);
			const close = () => {
				if (deleting) return;
				onSettle();
			};
			const confirm = () => {
				setDeleting(true);
				setError(null);
				deleteSession(request.sessionId).then(() => {
					setDeleting(false);
					onSettle();
				}).catch((reason) => {
					setDeleting(false);
					setError(reason instanceof Error ? reason.message : String(reason));
				});
			};
			const descendants = request.descendants ?? [];
			return (0, react.createElement)(ConfirmModal, {
				title: t("confirm.title"),
				closeLabel: t("close"),
				description: t("confirm.desc", { title: request.displayTitle }),
				onClose: close,
				footer: [(0, react.createElement)("button", {
					key: "cancel",
					type: "button",
					className: CLS.button + " " + CLS.buttonOutline,
					disabled: deleting,
					onClick: close
				}, t("cancel")), (0, react.createElement)("button", {
					key: "confirm",
					type: "button",
					className: CLS.button + " " + CLS.buttonOutline,
					"data-modal-autofocus": true,
					disabled: deleting,
					onClick: confirm
				}, t("confirm.action"))]
			}, (0, react.createElement)("div", { className: CLS.note }, t("confirm.retention")), descendants.length > 0 ? (0, react.createElement)("div", { className: CLS.lineage }, (0, react.createElement)("span", null, t("confirm.lineage", { count: descendants.length })), (0, react.createElement)("ul", { className: CLS.lineageList }, descendants.map((child) => (0, react.createElement)("li", { key: child.sessionId }, child.displayTitle === void 0 || child.displayTitle === "" ? child.sessionId : child.displayTitle)))) : null, deleting ? (0, react.createElement)("div", { className: CLS.status }, t("confirm.pending")) : null, error !== null ? (0, react.createElement)("div", {
				className: CLS.error,
				role: "alert"
			}, error) : null);
		}
		/** The overlay entry: nothing while no request is pending. */
		function SessionDeleteConfirmDialog({ useDeleteRequest, deleteSession, settleSessionDelete, t }) {
			const request = useDeleteRequest((pending) => pending);
			if (request === null) return null;
			return (0, react.createElement)(DeleteConfirmForm, {
				request,
				deleteSession,
				onSettle: settleSessionDelete,
				t
			}, request.seq);
		}
		/** The row's result notice, self-dismissing after a few seconds. */
		function DeleteNotice({ notice, onDone, t }) {
			const latestOnDone = react.useRef(onDone);
			latestOnDone.current = onDone;
			const seq = notice === null ? null : notice.seq;
			react.useEffect(() => {
				if (seq === null) return void 0;
				const timer = setTimeout(() => {
					latestOnDone.current();
				}, 4e3);
				return () => {
					clearTimeout(timer);
				};
			}, [seq]);
			if (notice === null) return null;
			if (typeof document === "undefined") return null;
			const count = notice.descendantCount ?? 0;
			const key = notice.kind !== "deleted" ? "notice.deleteFailed" : count > 0 ? "notice.deletedMany" : "notice.deleted";
			const ok = notice.kind === "deleted";
			return (0, react_dom.createPortal)((0, react.createElement)("div", {
				className: CLS.toast,
				role: "alert"
			}, ok ? (0, react.createElement)("span", { className: CLS.toastIcon }, (0, react.createElement)(CheckIcon)) : null, (0, react.createElement)("span", { className: CLS.toastText }, t(key, { count }))), document.body);
		}
		/**
		* Subagent descendants of one session, read from the Session Controller's
		* own list projection. Only `origin: 'subagent'` rows count: a fork is an
		* independent conversation and survives, matching the Host's lineage walk.
		* This preview is advisory — the Host re-walks the lineage from the durable
		* headers and is the only authority on what is actually removed.
		* @param sessions - the Session Controller.
		* @param rootId - the session whose descendants are wanted.
		* @returns the descendant summaries, root excluded, in breadth-first order.
		*/
		function collectDescendants(sessions, rootId) {
			const snapshot = sessions.list.getSnapshot();
			const childrenOf = /* @__PURE__ */ new Map();
			for (const id of snapshot.ids) {
				const summary = snapshot.byId[id];
				if (summary === void 0) continue;
				if (summary.origin !== "subagent") continue;
				if (summary.parentId === void 0) continue;
				const siblings = childrenOf.get(summary.parentId);
				if (siblings === void 0) childrenOf.set(summary.parentId, [id]);
				else siblings.push(id);
			}
			const out = [];
			const visited = /* @__PURE__ */ new Set([rootId]);
			const queue = [rootId];
			while (queue.length > 0) {
				const current = queue.shift();
				for (const childId of childrenOf.get(current) ?? []) {
					if (visited.has(childId)) continue;
					visited.add(childId);
					const summary = snapshot.byId[childId];
					out.push({
						sessionId: childId,
						displayTitle: summary?.displayTitle
					});
					queue.push(childId);
				}
			}
			return out;
		}
		/**
		* The Session currently open in the main panel, when one can be determined.
		*
		* A Session is "the current one" exactly while something retains it with
		* source `mainView`: ui-session's `publishMain()` scans for the Session whose
		* `retainedBy.mainView` is positive and hands that binding to every
		* session-scoped slot. `mainReference` is the field ui-workspace itself
		* compares against when it clears an archived current Session, so it is read
		* first; `selection` is the persisted record, which can already name the
		* Session while a reload is still restoring it.
		*
		* Both are private to ui-workspace. Every read is guarded and an unknown
		* answer means "not the open one", so a change in that shape degrades to
		* leaving the panel alone rather than clearing the wrong conversation.
		* @param ctx - the plugin's client context.
		* @returns the open Session id, or undefined when it cannot be read.
		*/
		function openSessionId(ctx) {
			let workspace;
			try {
				workspace = ctx.get("uiWorkspace");
			} catch {
				return;
			}
			if (workspace === void 0 || workspace === null) return void 0;
			const main = workspace.mainReference?.sessionId;
			if (typeof main === "string") return main;
			try {
				const selection = workspace.selection?.getSnapshot?.()?.sessionId;
				return typeof selection === "string" ? selection : void 0;
			} catch {
				return;
			}
		}
		/**
		* Leave the main panel when the conversation it shows has just been deleted.
		*
		* DSH clears the panel when the open Session is archived, but it has no
		* equivalent for a deleted one — it never deletes Sessions, so nothing
		* watches for that. Without this the panel keeps rendering the Session that
		* is gone: its title projection is gone with it, so the header falls back to
		* the raw session id, and the transcript it already loaded stays on screen.
		*
		* `clearMain()` is what ui-workspace calls on archive. It drops
		* `mainReference`, whose `mainView` retention is what made the Session the
		* current one; releasing it makes ui-session recompute the scoped binding as
		* absent, so the header and body re-render session-less, and the released
		* client-side instance takes its transcript with it.
		* @param ctx - the plugin's client context.
		* @param deletedIds - the Sessions the Host removed.
		* @returns whether the panel was left.
		*/
		function leaveDeletedConversation(ctx, deletedIds) {
			const open = openSessionId(ctx);
			if (open === void 0 || !deletedIds.includes(open)) return false;
			try {
				ctx.get("uiWorkspace")?.clearMain?.();
				return true;
			} catch {
				return false;
			}
		}
		/**
		* Required services for this half.
		*
		* `contextMenus` is the menu service; `sessions` is the list projection the
		* lineage preview and the post-delete refresh read; `slots` and `locale` are what
		* the two overlays register through. Declared here and merged by the bundle entry,
		* so the merged `inject` stays a single required set.
		*/
		const inject$1 = [
			"slots",
			"locale",
			"sessions",
			"contextMenus"
		];
		/**
		* Install this half: styles, dictionaries, the menu action and the two overlays.
		* @param ctx - the plugin's client context.
		*/
		function applySessionDelete(ctx) {
			const sessions = ctx.get("sessions");
			const t = ctx.locale.bind(NS);
			const requestStore = createRequestStore();
			const noticeStore = createRequestStore();
			let noticeSeq = 0;
			ensureStyles();
			const notify = (kind, descendantCount) => {
				noticeStore.set({
					kind,
					descendantCount,
					seq: ++noticeSeq
				});
			};
			const requestSessionDelete = (sessionId, displayTitle) => {
				requestStore.set({
					sessionId,
					displayTitle,
					descendants: collectDescendants(sessions, sessionId)
				});
			};
			const settleSessionDelete = () => {
				requestStore.set(null);
			};
			/** The display title of one session, falling back to its id. */
			const titleOf = (sessionId) => sessions?.list?.getSnapshot?.()?.byId?.[sessionId]?.displayTitle ?? sessionId;
			/**
			* The dialog sentence for one failed delete.
			*
			* The Host answers with a stable code plus a structured `details` payload, so the
			* readable text is built here in the user's language rather than echoing the
			* Host's English diagnostic. An unknown code keeps the raw code and message: that
			* is what keeps a new failure diagnosable before the dictionary catches up.
			* @param payload - the parsed response body, when it parsed.
			* @param response - the HTTP response, for the no-body fallbacks.
			* @param sessionId - the session the user asked to delete.
			* @returns the localized failure text.
			*/
			const failureText = (payload, response, sessionId) => {
				const title = titleOf(sessionId);
				if (typeof payload?.error !== "string") return t("error.http", { status: String(response.status) });
				const code = payload.error;
				const message = typeof payload.message === "string" ? payload.message : "";
				if (code === "session/delete-active") return (Array.isArray(payload?.details?.active) ? payload.details.active : []).some((entry) => entry?.sessionId === sessionId) ? t("error.activeSelf", { title }) : t("error.activeDescendant", { title });
				if (code === "session/delete-rollback-pending") return (Array.isArray(payload?.details?.pending) ? payload.details.pending : []).some((entry) => entry?.sessionId === sessionId) ? t("error.rollbackSelf", { title }) : t("error.rollbackDescendant", { title });
				if (code === "session/not-found") return t("error.notFound", { title });
				if (code === "session/delete-unsupported") return t("error.unsupported");
				if (code === "bad request") return t("error.badRequest");
				if (code === "session/delete-failed") return t("error.deleteFailed", { message });
				return message === "" ? code : code + ": " + message;
			};
			/**
			* Ask the Host to delete the session and its subagent lineage, then refresh the
			* Session projection so the rows leave the sidebar. The Workspace projection needs
			* no refresh: its follow stream relays the registry writes the Host delete
			* performs, so the accounting lands on its own.
			*
			* The call is a plain `fetch` to the route the Host half registers on the
			* Connection: `ctx.remote.<namespace>` can only be mounted from a generated
			* Typert contribution, and this bundle hand-writes both halves.
			* @param sessionId - the session to delete.
			*/
			const deleteSession = async (sessionId) => {
				try {
					const response = await fetch(DELETE_PATH, {
						method: "POST",
						headers: { "content-type": "application/json" },
						body: JSON.stringify({ sessionId })
					});
					let payload = null;
					try {
						payload = await response.json();
					} catch {
						payload = null;
					}
					if (!response.ok) throw new Error(failureText(payload, response, sessionId));
					await sessions.refresh();
					const deleted = payload?.deletedSessionIds ?? [sessionId];
					leaveDeletedConversation(ctx, deleted);
					notify("deleted", Math.max(0, deleted.length - 1));
				} catch (error) {
					notify("failed", 0);
					throw error;
				}
			};
			ctx.effect(() => ctx.locale.register(NS, {
				zh,
				en
			}), "session-delete: dictionaries");
			const dialogInjected = () => ({
				hooks: { deleteRequest: requestStore },
				deleteSession,
				settleSessionDelete
			});
			const noticeInjected = () => ({
				hooks: { notice: noticeStore },
				onDone: () => {
					noticeStore.set(null);
				}
			});
			ctx.effect(() => ctx.contextMenus.register({
				id: "session.delete",
				target: "session",
				order: 560,
				resolve: ({ sessionId, displayTitle }) => [{
					id: "delete",
					label: t("menu.delete"),
					icon: { key: "session.delete" },
					danger: true,
					separatorBefore: true,
					run: () => {
						requestSessionDelete(sessionId, displayTitle);
					}
				}]
			}), "session-delete: session menu action");
			ctx.slots.inject("contextMenu.icon", () => ctx.slots.register({
				name: "contextMenu.icon",
				key: "session.delete"
			}, TrashIcon));
			ctx.slots.inject("shell.overlay", () => ctx.slots.register({
				name: "shell.overlay",
				id: "workspace.session-delete",
				locale: NS,
				inject: dialogInjected
			}, SessionDeleteConfirmDialog));
			ctx.slots.inject("shell.overlay", () => ctx.slots.register({
				name: "shell.overlay",
				id: "workspace.session-delete-notice",
				locale: NS,
				inject: noticeInjected
			}, DeleteNotice));
		}
		//#endregion
		//#region src/client/index.ts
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
		/**
		* Required services: the union of what both halves need.
		*
		* Cordis reads a plain array as a REQUIRED set, so every name here must be
		* provided by the builds this plugin supports — and, unlike the Host half's
		* deferred inject, the client half has no long-lived "wait then register" step
		* that would justify splitting the list. `contextMenus` is the delete half's
		* addition and is declared by the bundle's `dsh.client.inject` in package.json.
		*/
		const inject = [.../* @__PURE__ */ new Set([...inject$2, ...inject$1])];
		/**
		* Apply both halves.
		*
		* Order is deliberate: the rollback half registers first, because a rollback
		* failure must be visible before anything else touches the page. Each half is
		* contained: a throw in one is logged and the other still applies.
		* @param ctx - the plugin's client context.
		*/
		function apply(ctx) {
			try {
				applyRollback(ctx);
			} catch (error) {
				console.error("[rollback] client half failed to apply; rollback UI is unavailable", error);
			}
			try {
				applySessionDelete(ctx);
			} catch (error) {
				console.error("[session-delete] client half failed to apply; the delete action is unavailable", error);
			}
		}
		//#endregion
		exports.apply = apply;
		exports.inject = inject;
		return module.exports;
	}
});
