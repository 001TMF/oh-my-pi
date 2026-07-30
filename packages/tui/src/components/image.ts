import { getKittyGraphics } from "../kitty-graphics";
import {
	getCellDimensions,
	getImageDimensions,
	type ImageDimensions,
	imageFallback,
	renderImage,
	TERMINAL,
} from "../terminal-capabilities";
import type { Component } from "../tui";

export interface ImageTheme {
	fallbackColor: (str: string) => string;
}

export interface ImageOptions {
	maxWidthCells?: number;
	maxHeightCells?: number;
	filename?: string;
	/** Shared budget that caps how many inline images render as live graphics. */
	budget?: ImageBudget;
	/**
	 * Stable identity for the underlying image (e.g. `toolCallId:index`). Lets the
	 * budget hand back the same graphics id across component re-creations so a
	 * repaint replaces the placement instead of stacking a duplicate.
	 */
	imageKey?: string;
}

const EMPTY_IDS: readonly number[] = [];
const EMPTY_TRANSMITS: readonly string[] = [];
const SAVE_CURSOR = "\x1b7";
const RESTORE_CURSOR = "\x1b8";
const MAX_KITTY_IMAGE_ID = 0xffffff;
type ImageBuffer = "main" | "alternate";
interface PendingTransmit {
	imageId: number;
	sequence: string;
}
// Direct placements reserve height with leading zero-width rows. Keep them
// non-plain so transcript blank-edge trimming does not collapse image-only blocks.
const RESERVED_IMAGE_ROW = "\x1b[0m";

/** Default count of inline images kept as live graphics before older ones fall back to text. */
export const DEFAULT_MAX_INLINE_IMAGES = 8;

let nextImageBudgetSeed = Math.floor(Math.random() * 0xffffff);
function nextImageIdSeed(): number {
	nextImageBudgetSeed = (nextImageBudgetSeed + 0x10000) & 0xffffff;
	return nextImageBudgetSeed || 1;
}
/**
 * Bounds how many inline images render as live terminal graphics at once.
 *
 * Terminal graphics protocols — Kitty especially — keep every transmitted image
 * in a per-terminal store and re-draw placements as content scrolls; text-clear
 * escapes (`CSI 2 J` / `CSI 3 J`) do not remove them. Unbounded, a session that
 * shows many images piles up placements plus store memory and leaves ghosts in
 * scrollback.
 *
 * The budget keeps the most recent `cap` images live and demotes older ones to
 * their text fallback. Demotion needs a full redraw (so off-screen rows are
 * rewritten) plus an explicit graphics purge of the demoted ids — {@link Image}
 * reports display order via {@link observe}, and the TUI drives the purge +
 * redraw on the frame after a new image pushes the count past the cap.
 *
 * `cap <= 0` disables budgeting: every image stays a live graphic.
 */
export class ImageBudget {
	#cap: number;
	#requestRender: () => void;
	#nextId: number;
	#keyToId = new Map<string, number>();
	#idToKey = new Map<number, string>();
	/** Display-order image ids observed during the in-flight pass. */
	#passIds: number[] = [];
	/**
	 * Suppress threshold reflected in the frame currently on the terminal: images
	 * at display indices `[0, #onTerminal)` are shown as text there.
	 */
	#onTerminal = 0;
	/** Suppress threshold the current/next render should apply. */
	#planned = 0;
	/**
	 * True while the in-flight pass applies a stricter threshold than the terminal
	 * shows — the demotion frame that must purge graphics and fully repaint.
	 */
	#applyingReset = false;
	#lastTotal = 0;
	#activeBuffer: ImageBuffer = "main";
	#bufferEpoch: Record<ImageBuffer, number> = { main: 0, alternate: 0 };
	#purgeIds: Record<ImageBuffer, number[]> = { main: [], alternate: [] };
	/** Image ids whose data is believed to be loaded in each terminal buffer's store. */
	#transmitted: Record<ImageBuffer, Set<number>> = {
		main: new Set<number>(),
		alternate: new Set<number>(),
	};
	/** Full-base64 transmit sequences queued for each terminal buffer. */
	#pendingTransmits: Record<ImageBuffer, PendingTransmit[]> = {
		main: [],
		alternate: [],
	};
	/** Every id handed to an Image, including unkeyed ids not yet rendered. */
	#allocatedIds = new Set<number>();
	// True while the in-flight pass is a partial/throwaway pass (the
	// non-multiplexer resize viewport fast path) that walks only the visible
	// tail, bottom-up. Such a pass cannot derive display order from observe()
	// call order, so its suppression decisions replay the committed split below.
	#stablePass = false;
	// Image ids shown as text in the frame currently on the terminal: the
	// display-order prefix [0, #onTerminal) of the last full pass, snapshotted by
	// id so a partial pass reproduces the on-screen live/text split without a
	// full, correctly-ordered walk.
	#suppressedIds = new Set<number>();

	constructor(
		cap: number = DEFAULT_MAX_INLINE_IMAGES,
		requestRender: () => void = () => {},
		imageIdSeed: number = nextImageIdSeed(),
	) {
		this.#cap = normalizeCap(cap);
		this.#requestRender = requestRender;
		this.#nextId = normalizeImageId(imageIdSeed);
	}

	get cap(): number {
		return this.#cap;
	}

	get enabled(): boolean {
		return this.#cap > 0;
	}

	setRequestRender(requestRender: () => void): void {
		this.#requestRender = requestRender;
	}

	setCap(cap: number): void {
		const next = normalizeCap(cap);
		if (next === this.#cap) return;
		this.#cap = next;
		this.#reconcile(this.#lastTotal);
	}

	/**
	 * Graphics id for a logical image generation. A non-empty `key` maps to the
	 * same id across component re-creations until {@link replaceId} advances the
	 * pixels to a new generation; a missing key gets a fresh id every call.
	 */
	acquireId(key?: string): number {
		if (key) {
			const existing = this.#keyToId.get(key);
			if (existing !== undefined) return existing;
			const id = this.#allocateId();
			this.#allocatedIds.add(id);
			this.#keyToId.set(key, id);
			this.#idToKey.set(id, key);
			return id;
		}
		const id = this.#allocateId();
		this.#allocatedIds.add(id);
		return id;
	}

	/**
	 * Replace one logical image generation with a fresh graphics id.
	 *
	 * The old id is purged, any not-yet-flushed transmit for it is discarded, and
	 * its stable key is rebound to the new id. Rotating the id also changes Kitty
	 * Unicode-placeholder bytes, so the differential renderer cannot mistake a
	 * new frame for the already-painted generation.
	 */
	replaceId(imageId: number, imageKey?: string): number {
		const key = this.#idToKey.get(imageId) ?? imageKey;
		this.#forgetKeyForId(imageId);

		const nextId = this.#allocateId();
		this.#allocatedIds.add(nextId);
		if (key) {
			this.#keyToId.set(key, nextId);
			this.#idToKey.set(nextId, key);
		}

		this.#retireId(imageId);

		for (let i = 0; i < this.#passIds.length; i++) {
			if (this.#passIds[i] === imageId) this.#passIds[i] = nextId;
		}
		if (this.#suppressedIds.delete(imageId)) this.#suppressedIds.add(nextId);

		return nextId;
	}

	/**
	 * Begin a render pass. Called by the renderer before composing the frame.
	 * Pass `stable: true` for a partial/throwaway pass that does not walk the
	 * whole tree in display order (the resize viewport fast path): {@link observe}
	 * then replays the last committed per-id decision instead of one derived from
	 * call order, and the pass must NOT be closed with {@link endPass}.
	 */
	beginPass(stable = false, buffer: ImageBuffer = "main"): void {
		this.#passIds.length = 0;
		this.#stablePass = stable;
		this.#activeBuffer = buffer;
		this.#applyingReset = !stable && this.#cap > 0 && this.#planned > this.#onTerminal;
	}

	/**
	 * Entering DECSET 1049 starts with an empty alternate-buffer image store.
	 * Forget only alternate state; main-buffer knowledge must survive the swap.
	 */
	resetAlternateBuffer(): void {
		const retired = this.#purgeIds.alternate;
		this.#transmitted.alternate.clear();
		this.#pendingTransmits.alternate = [];
		this.#purgeIds.alternate = [];
		this.#bufferEpoch.alternate += 1;
		this.#releaseRetiredIds(retired);
	}

	/** Cache token for image components rendered into the active terminal buffer. */
	get storeVersion(): string {
		return `${this.#activeBuffer}:${this.#bufferEpoch[this.#activeBuffer]}`;
	}

	/**
	 * Record an image in display order and report whether it must render its text
	 * fallback this frame. Called by every {@link Image} during render — including
	 * on a cache hit, so the image keeps its display-order slot.
	 *
	 * During a `stable` pass ({@link beginPass}) the call order and visible subset
	 * are not authoritative, so the decision is the committed on-terminal split
	 * (`#suppressedIds`) keyed by id — order- and partiality-independent.
	 */
	observe(imageId: number): boolean {
		if (this.#stablePass) {
			const suppressed = this.#cap > 0 && this.#suppressedIds.has(imageId);
			if (suppressed) this.#forgetKeyForId(imageId);
			return suppressed;
		}
		const index = this.#passIds.length;
		this.#passIds.push(imageId);
		const suppressed = this.#cap > 0 && index < this.#planned;
		if (suppressed) this.#forgetKeyForId(imageId);
		return suppressed;
	}

	/**
	 * End a render pass. Returns true when this frame must purge graphics and
	 * fully repaint to apply a stricter budget; read the ids via
	 * {@link takePurgeIds}.
	 */
	endPass(): boolean {
		const total = this.#passIds.length;
		this.#lastTotal = total;
		let reset = false;
		if (this.#applyingReset) {
			for (let i = this.#onTerminal; i < this.#planned && i < total; i++) {
				const id = this.#passIds[i];
				// d=I frees the data too, so the image must re-transmit if it returns.
				this.#retireId(id, true);
				this.#forgetKeyForId(id);
			}
			this.#onTerminal = this.#planned;
			this.#applyingReset = false;
			reset = true;
		}
		this.#reconcile(total);
		// Snapshot the committed display-order suppression by id: the prefix
		// [0, #onTerminal) is what the terminal currently shows as text. Partial
		// passes replay this per id (see #stablePass) instead of re-deriving it
		// from a reversed, tail-only walk.
		this.#suppressedIds = new Set(this.#passIds.slice(0, this.#onTerminal));
		return reset;
	}

	/** Image ids to delete from the terminal this frame; clears the pending set. */
	takePurgeIds(buffer: ImageBuffer = "main"): readonly number[] {
		if (this.#purgeIds[buffer].length === 0) return EMPTY_IDS;
		const ids = this.#purgeIds[buffer];
		this.#purgeIds[buffer] = [];
		this.#releaseRetiredIds(ids);
		return ids;
	}

	/** All image ids believed to be loaded in the terminal store; clears tracking. */
	takeAllTransmittedIds(): readonly number[] {
		const ids = [
			...new Set([
				...this.#transmitted.main,
				...this.#transmitted.alternate,
				...this.#purgeIds.main,
				...this.#purgeIds.alternate,
			]),
		];
		this.#transmitted.main.clear();
		this.#transmitted.alternate.clear();
		this.#purgeIds.main = [];
		this.#purgeIds.alternate = [];
		this.#pendingTransmits.main = [];
		this.#pendingTransmits.alternate = [];
		this.#bufferEpoch.main += 1;
		this.#bufferEpoch.alternate += 1;
		this.#allocatedIds.clear();
		this.#keyToId.clear();
		this.#idToKey.clear();
		return ids.length > 0 ? ids : EMPTY_IDS;
	}

	/** Whether `imageId`'s data still needs to be transmitted to the terminal. */
	shouldTransmit(imageId: number): boolean {
		return !this.#transmitted[this.#activeBuffer].has(imageId);
	}

	/**
	 * Queue a one-time transmit for `imageId`. No-op if already transmitted, so a
	 * repeated call (e.g. a width-change re-render) never re-sends the data.
	 */
	enqueueTransmit(imageId: number, sequence: string): void {
		const transmitted = this.#transmitted[this.#activeBuffer];
		if (transmitted.has(imageId)) return;
		transmitted.add(imageId);
		this.#pendingTransmits[this.#activeBuffer].push({ imageId, sequence });
	}

	/** Whether a frame has image data queued but not yet written to the terminal. */
	hasPendingTransmits(buffer: ImageBuffer = "main"): boolean {
		return this.#pendingTransmits[buffer].length > 0;
	}

	/**
	 * True when the budget has nothing in flight: no live images observed on
	 * the last pass, no queued transmits, no pending purges, and no stricter
	 * threshold left to apply. A component-scoped frame may skip the observe
	 * pass only then — a partial tree walk would under-count display order.
	 */
	get quiescent(): boolean {
		return (
			this.#lastTotal === 0 &&
			this.#pendingTransmits.main.length === 0 &&
			this.#pendingTransmits.alternate.length === 0 &&
			this.#purgeIds.main.length === 0 &&
			this.#purgeIds.alternate.length === 0 &&
			this.#planned === this.#onTerminal
		);
	}

	/** Transmit sequences to write before this frame's placements; clears the queue. */
	takeTransmits(buffer: ImageBuffer = "main"): readonly string[] {
		if (this.#pendingTransmits[buffer].length === 0) return EMPTY_TRANSMITS;
		const sequences = this.#pendingTransmits[buffer].map(pending => pending.sequence);
		this.#pendingTransmits[buffer] = [];
		return sequences;
	}

	/**
	 * Drop transmit tracking so every still-live image re-enqueues its data
	 * (`a=t`) on the next render. Recovers when the terminal dropped the original
	 * transmit — e.g. Ghostty discarding graphics sent during its post-startup
	 * window — where a placement-only replay can never bind a Unicode placeholder.
	 * Pair with a component invalidate + forced repaint so the data and placement
	 * re-emit together; keeps no base64 in budget state (the transmit-once design).
	 */
	forgetTransmitted(): void {
		this.#transmitted.main.clear();
		this.#transmitted.alternate.clear();
		this.#pendingTransmits.main = [];
		this.#pendingTransmits.alternate = [];
		this.#bufferEpoch.main += 1;
		this.#bufferEpoch.alternate += 1;
	}

	#forgetKeyForId(id: number): void {
		const key = this.#idToKey.get(id);
		if (key === undefined) return;
		this.#idToKey.delete(id);
		if (this.#keyToId.get(key) === id) this.#keyToId.delete(key);
	}

	#allocateId(): number {
		for (let attempt = 0; attempt < MAX_KITTY_IMAGE_ID; attempt++) {
			const id = this.#nextId;
			this.#nextId = (this.#nextId + 1) & MAX_KITTY_IMAGE_ID || 1;
			if (!this.#imageIdInUse(id)) return id;
		}
		throw new Error("Kitty image id space is exhausted");
	}

	#imageIdInUse(id: number): boolean {
		return (
			this.#allocatedIds.has(id) ||
			this.#idToKey.has(id) ||
			this.#transmitted.main.has(id) ||
			this.#transmitted.alternate.has(id) ||
			this.#purgeIds.main.includes(id) ||
			this.#purgeIds.alternate.includes(id) ||
			this.#pendingTransmits.main.some(pending => pending.imageId === id) ||
			this.#pendingTransmits.alternate.some(pending => pending.imageId === id) ||
			this.#passIds.includes(id) ||
			this.#suppressedIds.has(id)
		);
	}

	#retireId(id: number, forceActiveBuffer = false): void {
		for (const buffer of ["main", "alternate"] as const) {
			const wasTransmitted = this.#transmitted[buffer].delete(id);
			const hadPendingTransmit = this.#pendingTransmits[buffer].some(pending => pending.imageId === id);
			this.#pendingTransmits[buffer] = this.#pendingTransmits[buffer].filter(pending => pending.imageId !== id);
			if (
				(wasTransmitted || hadPendingTransmit || (forceActiveBuffer && buffer === this.#activeBuffer)) &&
				!this.#purgeIds[buffer].includes(id)
			) {
				this.#purgeIds[buffer].push(id);
			}
		}
	}

	#releaseRetiredIds(ids: readonly number[]): void {
		for (const id of ids) {
			if (
				!this.#idToKey.has(id) &&
				!this.#transmitted.main.has(id) &&
				!this.#transmitted.alternate.has(id) &&
				!this.#purgeIds.main.includes(id) &&
				!this.#purgeIds.alternate.includes(id) &&
				!this.#pendingTransmits.main.some(pending => pending.imageId === id) &&
				!this.#pendingTransmits.alternate.some(pending => pending.imageId === id) &&
				!this.#passIds.includes(id) &&
				!this.#suppressedIds.has(id)
			) {
				this.#allocatedIds.delete(id);
			}
		}
	}

	#reconcile(total: number): void {
		const desired = this.#cap > 0 ? Math.max(0, total - this.#cap) : 0;
		if (desired === this.#planned) {
			// Budget relaxed without a stricter frame (cap raised or images
			// removed): surviving graphics are untouched and re-exposed rows
			// repaint normally, so just track the looser threshold.
			if (this.#planned < this.#onTerminal) this.#onTerminal = this.#planned;
			return;
		}
		this.#planned = desired;
		// More images must be demoted than the terminal shows: schedule the purge +
		// full-redraw frame. Fewer: no ghosts to clear, so just catch the tracking
		// up — a normal repaint re-exposes the un-demoted images. Either way a
		// render is needed to apply the new threshold.
		if (desired <= this.#onTerminal) this.#onTerminal = desired;
		this.#requestRender();
	}
}

function normalizeCap(cap: number): number {
	if (!Number.isFinite(cap)) return 0;
	return Math.max(0, Math.trunc(cap));
}

function normalizeImageId(imageId: number): number {
	if (!Number.isFinite(imageId)) return 1;
	const normalized = Math.trunc(imageId) & MAX_KITTY_IMAGE_ID;
	return normalized || 1;
}

export class Image implements Component {
	#base64Data: string;
	#mimeType: string;
	#dimensions: ImageDimensions;
	#theme: ImageTheme;
	#options: ImageOptions;
	#budget?: ImageBudget;
	#imageId?: number;

	#cachedLines?: string[];
	#cachedWidth?: number;
	#cachedSuppressed = false;
	#cachedImageProtocol: typeof TERMINAL.imageProtocol = null;
	#cachedCellWidthPx = 0;
	#cachedCellHeightPx = 0;
	#cachedKittyUnicodePlaceholders = false;
	#cachedStoreVersion = "";
	// Tallest graphic placement this image has rendered. The text fallback
	// pads itself to this height so a budget demotion never shrinks the block
	// (its rows may already be committed to native scrollback).
	#renderedGraphicRows = 0;

	constructor(
		base64Data: string,
		mimeType: string,
		theme: ImageTheme,
		options: ImageOptions = {},
		dimensions?: ImageDimensions,
	) {
		this.#base64Data = base64Data;
		this.#mimeType = mimeType;
		this.#theme = theme;
		this.#options = options;
		this.#dimensions = dimensions || getImageDimensions(base64Data, mimeType) || { widthPx: 800, heightPx: 600 };
		this.#budget = options.budget;
		this.#imageId = options.budget ? options.budget.acquireId(options.imageKey) : undefined;
	}

	/**
	 * Replace the pixels used by this mounted image component.
	 *
	 * Budgeted images rotate to a fresh Kitty graphics id so the old terminal
	 * store entry can be purged and Unicode-placeholder rows necessarily change.
	 * The caller remains responsible for requesting a TUI render after mutation.
	 */
	setData(base64Data: string, mimeType: string, dimensions?: ImageDimensions): void {
		const dataChanged = base64Data !== this.#base64Data || mimeType !== this.#mimeType;
		const nextDimensions = dimensions || getImageDimensions(base64Data, mimeType) || { widthPx: 800, heightPx: 600 };
		const dimensionsChanged =
			nextDimensions.widthPx !== this.#dimensions.widthPx || nextDimensions.heightPx !== this.#dimensions.heightPx;
		if (!dataChanged && !dimensionsChanged) return;

		this.#base64Data = base64Data;
		this.#mimeType = mimeType;
		this.#dimensions = nextDimensions;
		if (dataChanged && this.#budget !== undefined && this.#imageId !== undefined) {
			this.#imageId = this.#budget.replaceId(this.#imageId, this.#options.imageKey);
		}
		this.invalidate();
	}

	invalidate(): void {
		this.#cachedLines = undefined;
		this.#cachedWidth = undefined;
	}

	render(width: number): readonly string[] {
		const imageProtocol = TERMINAL.imageProtocol;
		const hasProtocol = imageProtocol != null;
		const cellDimensions = getCellDimensions();
		const kittyUnicodePlaceholders = getKittyGraphics().unicodePlaceholders;
		const storeVersion = this.#budget?.storeVersion ?? "";
		// observe() must run on every pass — even a cache hit — so the image keeps
		// its display-order slot in the budget. Only graphics-capable frames count
		// toward (and are demoted by) the budget; without a protocol every image is
		// already text.
		const suppressed = hasProtocol && this.#budget !== undefined ? this.#budget.observe(this.#imageId ?? 0) : false;

		if (
			this.#cachedLines &&
			this.#cachedWidth === width &&
			this.#cachedSuppressed === suppressed &&
			this.#cachedImageProtocol === imageProtocol &&
			this.#cachedCellWidthPx === cellDimensions.widthPx &&
			this.#cachedCellHeightPx === cellDimensions.heightPx &&
			this.#cachedKittyUnicodePlaceholders === kittyUnicodePlaceholders &&
			this.#cachedStoreVersion === storeVersion
		) {
			return this.#cachedLines;
		}

		const cap = this.#options.maxWidthCells;
		const maxWidth = cap != null && cap > 0 ? Math.min(width - 2, cap) : width - 2;

		let lines: string[];

		if (hasProtocol && !suppressed) {
			// Transmit the data once (keyed by id); thereafter renderImage returns
			// just the placement, so repaints never re-send the base64.
			const needsTransmit = this.#imageId != null && (this.#budget?.shouldTransmit(this.#imageId) ?? false);
			const result = renderImage(this.#base64Data, this.#dimensions, {
				maxWidthCells: maxWidth,
				maxHeightCells: this.#options.maxHeightCells,
				imageId: this.#imageId,
				includeTransmit: needsTransmit,
			});

			if (result?.transmit && this.#imageId != null && this.#budget !== undefined) {
				this.#budget.enqueueTransmit(this.#imageId, result.transmit);
			}

			if (result?.lines) {
				// Unicode placeholders: the image is already a block of real text-cell
				// lines (line 0 carries the virtual-placement APC). No cursor moves.
				lines = result.lines;
			} else if (result) {
				// Direct placement: return `rows` lines so TUI accounts for image
				// height. First (rows-1) lines are empty (TUI clears them); the last
				// saves the final-row cursor, moves up to the image origin, emits the
				// image sequence, then restores the final-row cursor. Save/restore is
				// required because CUU clamps at the viewport top when leading rows are
				// clipped away.
				lines = [];
				for (let i = 0; i < result.rows - 1; i++) {
					lines.push(RESERVED_IMAGE_ROW);
				}
				const cursorRows = result.rows - 1;
				const moveUp = cursorRows > 0 ? `\x1b[${cursorRows}A` : "";
				const placement = moveUp + (result.sequence ?? "");
				lines.push(cursorRows > 0 ? SAVE_CURSOR + placement + RESTORE_CURSOR : placement);
			} else {
				lines = this.#fallbackLines();
			}
			this.#renderedGraphicRows = Math.max(this.#renderedGraphicRows, lines.length);
		} else {
			lines = this.#fallbackLines();
		}

		this.#cachedLines = lines;
		this.#cachedWidth = width;
		this.#cachedSuppressed = suppressed;
		this.#cachedImageProtocol = imageProtocol;
		this.#cachedCellWidthPx = cellDimensions.widthPx;
		this.#cachedCellHeightPx = cellDimensions.heightPx;
		this.#cachedKittyUnicodePlaceholders = kittyUnicodePlaceholders;
		this.#cachedStoreVersion = storeVersion;

		return lines;
	}

	/**
	 * Text fallback, height-preserving once a graphic has rendered: a demoted
	 * image must keep occupying the rows its placement used, because those
	 * rows may already be committed to native scrollback — shrinking the block
	 * would shift everything below it and force the renderer's commit-resync
	 * (stale band + recommit). Reserved rows stay non-plain so blank-edge
	 * trimming cannot collapse the block either.
	 */
	#fallbackLines(): string[] {
		const fallback = this.#theme.fallbackColor(
			imageFallback(this.#mimeType, this.#dimensions, this.#options.filename),
		);
		if (this.#renderedGraphicRows <= 1) return [fallback];
		const lines: string[] = [];
		for (let i = 0; i < this.#renderedGraphicRows - 1; i++) {
			lines.push(RESERVED_IMAGE_ROW);
		}
		lines.push(fallback);
		return lines;
	}
}
