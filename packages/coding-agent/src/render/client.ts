/**
 * Panel-server client + one-shot snapshot — port of codex-hd
 * `protein_view_panel/client.rs`, generalized over `RendererKind`.
 *
 * The binary is always resolved by {@link binaryForKind} (env/allowlist) — never
 * from the sidecar. NDJSON framing reuses `writeFrame` from the MCP stdio
 * transport; line reading uses the bounded reader in `./protocol`.
 */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { writeFrame } from "../mcp/transports/stdio";
import { enqueueAction, type PanelAction, requestFor, resizeAction, setupActions } from "./actions";
import {
	PANEL_PROTOCOL,
	PANEL_PROTOCOL_VERSION,
	parseServerMessage,
	readBoundedLines,
	SERVER_READY_TIMEOUT_MS,
	SERVER_RESPONSE_TIMEOUT_MS,
	type ServerReady,
	type SuccessfulResponse,
	successfulResponse,
} from "./protocol";
import {
	binaryForKind,
	MAX_FRAME_BYTES,
	type PanelFailure,
	type PanelFrame,
	type PanelViewport,
	type PixelSize,
	type RenderSidecar,
	type RenderSnapshot,
} from "./types";

async function withTimeout<T>(promise: Promise<T>, ms: number, onTimeout: PanelFailure): Promise<T> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	const timeout = new Promise<never>((_, reject) => {
		timer = setTimeout(() => reject(new PanelError(onTimeout)), ms);
	});
	try {
		return await Promise.race([promise, timeout]);
	} finally {
		if (timer) clearTimeout(timer);
	}
}

export class PanelError extends Error {
	constructor(readonly failure: PanelFailure) {
		super(`render: panel failure — ${failure}`);
	}
}

/**
 * One-shot render: `<binary> <data> --snapshot <png> --snapshot-width W --snapshot-height H`.
 * Returns the inline PNG plus a text digest. Reuses no live-surface machinery —
 * the caller inlines the PNG through the existing static image path.
 * Flags verified against proteinview --help (--snapshot-width/-height, default 1920x1080).
 */
export async function snapshot(sidecar: RenderSidecar, size: PixelSize, signal?: AbortSignal): Promise<RenderSnapshot> {
	const binary = binaryForKind(sidecar.kind);
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "render-snap-"));
	const png = path.join(dir, "frame.png");
	try {
		const proc = Bun.spawn(
			[
				binary,
				sidecar.dataPath,
				"--snapshot",
				png,
				"--snapshot-width",
				String(size.widthPx),
				"--snapshot-height",
				String(size.heightPx),
			],
			{ stdin: "ignore", stdout: "ignore", stderr: "ignore" },
		);
		const onAbort = () => proc.kill();
		signal?.addEventListener("abort", onAbort, { once: true });
		const code = await proc.exited;
		signal?.removeEventListener("abort", onAbort);
		if (code !== 0) throw new PanelError("launch");
		if (!fs.existsSync(png)) throw new PanelError("output");
		const st = fs.statSync(png);
		if (st.size === 0 || st.size > MAX_FRAME_BYTES) throw new PanelError("output");
		const pngBase64 = Buffer.from(fs.readFileSync(png)).toString("base64");
		return {
			pngBase64,
			mimeType: "image/png",
			dimensions: { widthPx: size.widthPx, heightPx: size.heightPx },
			digest: JSON.stringify({
				kind: sidecar.kind,
				source: sidecar.source,
				presentation: sidecar.presentation,
				overlays: sidecar.overlays?.length ?? 0,
			}),
		};
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
}

/**
 * Live panel client: spawns `<binary> <data> --panel-server …`, drives the
 * NDJSON request/response loop, coalesces resize/rotate/pan, and emits decoded
 * frames via `onFrame`. `dispose()` kills the child (Kitty-id purge is the
 * consuming surface's job — see the deferred `render-panel` component).
 */
export class PanelClient {
	#proc: ReturnType<typeof Bun.spawn> | null = null;
	#queue: PanelAction[] = [];
	#pendingResize: PanelViewport | null = null;
	#wake: (() => void) | null = null;
	#disposed = false;
	#viewport: PanelViewport;

	constructor(
		private readonly sidecar: RenderSidecar,
		viewport: PanelViewport,
		private readonly onFrame: (frame: PanelFrame) => void,
		private readonly onFailure: (failure: PanelFailure) => void,
	) {
		this.#viewport = viewport;
		void this.#run();
	}

	/** Queue a key/resize action; coalesced with any pending work. */
	send(action: PanelAction): void {
		if (this.#disposed) return;
		if (action.type === "resize") {
			this.#pendingResize = {
				columns: this.#viewport.columns,
				rows: this.#viewport.rows,
				widthPx: action.width,
				heightPx: action.height,
			};
			this.#queue = this.#queue.filter(a => a.type !== "render");
		} else {
			enqueueAction(this.#queue, action);
		}
		this.#wake?.();
	}

	dispose(): void {
		this.#disposed = true;
		this.#wake?.();
		this.#proc?.kill();
		this.#proc = null;
	}

	#nextCommand(): Promise<void> {
		return new Promise<void>(resolve => {
			this.#wake = () => {
				this.#wake = null;
				resolve();
			};
		});
	}

	async #run(): Promise<void> {
		try {
			await this.#drive();
		} catch (error) {
			if (!this.#disposed) this.onFailure(error instanceof PanelError ? error.failure : "protocol");
		} finally {
			this.#proc?.kill();
			this.#proc = null;
		}
	}

	async #drive(): Promise<void> {
		const binary = binaryForKind(this.sidecar.kind);
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "render-panel-"));
		const output = path.join(dir, "frame.png");
		const proc = Bun.spawn(
			[
				binary,
				this.sidecar.dataPath,
				"--panel-server",
				"--output",
				output,
				"--panel-width",
				String(this.#viewport.widthPx),
				"--panel-height",
				String(this.#viewport.heightPx),
			],
			{ stdin: "pipe", stdout: "pipe", stderr: "ignore" },
		);
		this.#proc = proc;
		const stdin = proc.stdin;
		const lines = readBoundedLines(proc.stdout as ReadableStream<Uint8Array>);

		try {
			// Ready handshake.
			const first = await withTimeout(lines.next(), SERVER_READY_TIMEOUT_MS, "protocol");
			if (first.done) throw new PanelError("protocol");
			const ready = parseServerMessage(first.value);
			if (ready.type !== "ready" || ready.protocol !== PANEL_PROTOCOL || ready.version !== PANEL_PROTOCOL_VERSION) {
				throw new PanelError("protocol");
			}
			let latest: SuccessfulResponse = { revision: ready.revision, state: ready.state, frame: ready.frame };
			let nextId = 1;

			// Reconcile sidecar → server.
			for (const action of setupActions(this.sidecar, latest.state)) {
				latest = await this.#roundtrip(stdin, lines, nextId++, action, output);
			}
			this.#emit(latest, output);

			// Main loop.
			for (;;) {
				if (this.#disposed) return;
				if (this.#queue.length === 0 && !this.#pendingResize) await this.#nextCommand();
				if (this.#disposed) return;

				let action: PanelAction;
				if (this.#pendingResize) {
					const r = this.#pendingResize;
					this.#pendingResize = null;
					this.#viewport = r;
					action = resizeAction(r.widthPx, r.heightPx);
				} else {
					const next = this.#queue.shift();
					if (!next) continue;
					action = next;
				}
				latest = await this.#roundtrip(stdin, lines, nextId++, action, output);
				if (!this.#pendingResize) this.#emit(latest, output);
			}
		} finally {
			await lines.return?.(undefined);
		}
	}

	async #roundtrip(
		stdin: import("bun").FileSink,
		lines: AsyncGenerator<string>,
		id: number,
		action: PanelAction,
		output: string,
	): Promise<SuccessfulResponse> {
		if (!writeFrame(stdin, `${JSON.stringify(requestFor(action, id))}\n`)) throw new PanelError("backend");
		const msg = await withTimeout(lines.next(), SERVER_RESPONSE_TIMEOUT_MS, "protocol");
		if (msg.done) throw new PanelError("protocol");
		const reply = successfulResponse(parseServerMessage(msg.value), id);
		if (reply.kind === "rejected") throw new PanelError("backend");
		if (reply.response.frame.path !== output || reply.response.frame.mimeType !== "image/png") {
			throw new PanelError("output");
		}
		return reply.response;
	}

	#emit(latest: SuccessfulResponse, output: string): void {
		let bytes: Buffer;
		try {
			bytes = fs.readFileSync(output);
		} catch {
			throw new PanelError("output");
		}
		if (bytes.length === 0 || bytes.length > MAX_FRAME_BYTES) throw new PanelError("output");
		this.onFrame({
			revision: latest.revision,
			widthPx: latest.frame.width,
			heightPx: latest.frame.height,
			autoRotate: latest.state.camera.autoRotate,
			pngBase64: bytes.toString("base64"),
		});
	}
}

if (import.meta.main) {
	// binaryForKind is the trust boundary the client must honor.
	console.assert(binaryForKind("molecule", {}) === "proteinview", "molecule fallback");
	console.assert(binaryForKind("molecule", { PROTEINVIEW_BIN: "/x" }) === "/x", "env override");
	let threw = false;
	try {
		binaryForKind("nope" as RenderSidecar["kind"], {});
	} catch {
		threw = true;
	}
	console.assert(threw, "unknown kind rejected");
	// Reference the panel type so the self-check exercises the export surface.
	console.assert(typeof PanelClient === "function", "PanelClient exported");
	console.assert(typeof snapshot === "function", "snapshot exported");
	const _touchReady: ServerReady["type"] = "ready";
	console.assert(_touchReady === "ready", "protocol types linked");
	console.log("render/client self-check ok");
}
