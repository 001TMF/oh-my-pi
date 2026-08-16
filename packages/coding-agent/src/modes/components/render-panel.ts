/**
 * Live interactive render panel (P2).
 *
 * Mounts as a focused overlay (via `ExtensionUIContext.custom(..,{overlay:true})`)
 * and drives a {@link PanelClient} live loop: decoded keys → panel actions,
 * server frames → `Image.setData` on the existing inline-image surface, and a
 * server-authoritative auto-rotate tick. All the heavy lifting already exists —
 * this component is only the wiring: focus routing is the overlay's job, the
 * NDJSON protocol / coalescing is the client's, the Kitty-id purge is `setData`'s.
 */

import { type Component, getCellDimensions, Image, parseKey, type TUI } from "@oh-my-pi/pi-tui";
import { actionForKey, type PanelAction, resizeAction } from "../../render/actions";
import { PanelClient } from "../../render/client";
import type { PanelFailure, PanelFrame, PanelViewport, RenderSidecar } from "../../render/types";
import type { Theme } from "../theme/theme";

// 1×1 transparent PNG — seeds the Image so the first paint has data before the
// first real frame arrives; setData replaces it.
const SEED_PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAAC0lEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";

const ROTATE_TICK_MS = 66;

/** Pure key decision — the one branch with a runnable self-check below. */
export function panelKey(data: string): { close: boolean; action: PanelAction | null } {
	const key = parseKey(data);
	if (key === "escape" || key === "q" || key === "ctrl+c") return { close: true, action: null };
	return { close: false, action: key ? actionForKey(key) : null };
}

export class RenderPanel implements Component {
	readonly #tui: TUI;
	readonly #image: Image;
	readonly #client: PanelClient;
	readonly #done: () => void;
	readonly #tick: ReturnType<typeof setInterval>;
	readonly #hint: string;

	#autoRotate = false;
	#failure: PanelFailure | null = null;
	#lastWidthPx = 0;
	#lastHeightPx = 0;
	#cachedLines: readonly string[] | undefined;
	#cachedWidth = -1;
	#cachedImageLines: readonly string[] | undefined;
	#disposed = false;

	constructor(tui: TUI, theme: Theme, sidecar: RenderSidecar, done: () => void) {
		this.#tui = tui;
		this.#done = done;
		this.#hint = theme.fg(
			"muted",
			"hjkl/arrows rotate · wasd pan · +/- zoom · c color · v viz · space auto-rotate · q close",
		);
		this.#image = new Image(
			SEED_PNG,
			"image/png",
			{ fallbackColor: s => theme.fg("toolOutput", s) },
			{ budget: tui.imageBudget, imageKey: `render:${sidecar.source}:${Date.now()}` },
		);

		const viewport = this.#viewport();
		this.#lastWidthPx = viewport.widthPx;
		this.#lastHeightPx = viewport.heightPx;
		this.#client = new PanelClient(
			sidecar,
			viewport,
			frame => this.#onFrame(frame),
			failure => this.#onFailure(failure),
		);

		// ponytail: assumes the panel-server advances rotation on a bare `render`
		// request while `state.camera.autoRotate` is on (codex proteinview
		// --panel-server semantics). If a server instead pushes frames unprompted,
		// make this a no-op and let #onFrame self-schedule.
		this.#tick = setInterval(() => {
			if (this.#autoRotate && !this.#disposed) this.#client.send({ type: "render" });
		}, ROTATE_TICK_MS);
	}

	/** Current viewport in cells + pixels; last row reserved for the key hint. */
	#viewport(): PanelViewport {
		const cell = getCellDimensions();
		const columns = this.#tui.terminal.columns;
		const rows = Math.max(1, this.#tui.terminal.rows - 1);
		return { columns, rows, widthPx: columns * cell.widthPx, heightPx: rows * cell.heightPx };
	}

	#onFrame(frame: PanelFrame): void {
		this.#failure = null;
		this.#autoRotate = frame.autoRotate;
		this.#image.setData(frame.pngBase64, "image/png", { widthPx: frame.widthPx, heightPx: frame.heightPx });
		this.#cachedLines = undefined;
		this.#tui.requestRender();
	}

	#onFailure(failure: PanelFailure): void {
		this.#failure = failure;
		this.#cachedLines = undefined;
		this.#tui.requestRender();
		// launch/backend/protocol/output are terminal — close the panel.
		this.#done();
	}

	render(width: number): readonly string[] {
		if (this.#failure) {
			return [`render: panel failure — ${this.#failure} (q to close)`];
		}

		// Send a resize when the pixel viewport actually changed (guard 0×0 until
		// the terminal answers the cell-size query). The client coalesces resizes.
		const vp = this.#viewport();
		if (vp.widthPx > 0 && vp.heightPx > 0 && (vp.widthPx !== this.#lastWidthPx || vp.heightPx !== this.#lastHeightPx)) {
			this.#lastWidthPx = vp.widthPx;
			this.#lastHeightPx = vp.heightPx;
			this.#client.send(resizeAction(vp.widthPx, vp.heightPx));
		}

		const imageLines = this.#image.render(width);
		if (this.#cachedLines && width === this.#cachedWidth && imageLines === this.#cachedImageLines) {
			return this.#cachedLines;
		}
		this.#cachedWidth = width;
		this.#cachedImageLines = imageLines;
		this.#cachedLines = [...imageLines, this.#hint];
		return this.#cachedLines;
	}

	handleInput(data: string): void {
		const { close, action } = panelKey(data);
		if (close) {
			this.#done();
			return;
		}
		if (action) this.#client.send(action);
		// TUI requests the render after handleInput returns.
	}

	invalidate(): void {
		this.#cachedLines = undefined;
		this.#cachedImageLines = undefined;
		this.#image.invalidate();
	}

	dispose(): void {
		if (this.#disposed) return;
		this.#disposed = true;
		clearInterval(this.#tick);
		this.#client.dispose();
	}
}

if (import.meta.main) {
	const esc = panelKey("\x1b");
	console.assert(esc.close && esc.action === null, "escape closes");
	const ctrlc = panelKey("\x03");
	console.assert(ctrlc.close, "ctrl+c closes");
	const q = panelKey("q");
	console.assert(q.close && q.action === null, "q closes");
	const l = panelKey("l");
	console.assert(!l.close && l.action?.type === "rotate", "l rotates, no close");
	const space = panelKey(" ");
	console.assert(!space.close && space.action?.type === "toggle", "space toggles auto-rotate");
	const unmapped = panelKey("\x1b[200~"); // bracketed-paste start → not a panel key
	console.assert(!unmapped.close && unmapped.action === null, "unmapped → no-op");
	console.log("render-panel self-check ok");
}
