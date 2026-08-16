/**
 * render() kernel types — view-agnostic.
 *
 * Port + generalization of codex-hd's `proteinview-live-v1` protein viewer into
 * a `kind`-discriminated render kernel. The renderer executable is NEVER carried
 * in untrusted data: the sidecar names a `kind`, and {@link binaryForKind}
 * resolves that to a trusted binary from the environment / allowlist only. This
 * preserves codex's `proteinview_bin`-is-ignored trust boundary.
 */

export type RendererKind = "molecule" | "chart" | "heatmap" | "msa";

/** One highlight/annotation. Generalizes proteinview's `residue_colors`. */
export interface OverlaySpec {
	/** Clean ASCII identifier (e.g. a chain id). */
	chain: string;
	residueNumber: number;
	/** Optional uppercase ASCII insertion code. */
	insertionCode?: string;
	/** 6-char uppercase hex, no leading `#`. */
	color: string;
}

/** Validated adjacent sidecar: `<output>.render.json`, schema `render-live-v1`. */
export interface RenderSidecar {
	schema: "render-live-v1";
	kind: RendererKind;
	/** Absolute path to a validated regular data file. */
	dataPath: string;
	/** Clean label, <= 64 chars. */
	source: string;
	/** Kind-scoped, value-whitelisted per kind. */
	presentation: Record<string, string>;
	overlays?: OverlaySpec[];
	// NOTE: no binary/argv field — resolution is client-side & trusted.
}

export interface PixelSize {
	widthPx: number;
	heightPx: number;
}

export interface PanelViewport {
	columns: number;
	rows: number;
	widthPx: number;
	heightPx: number;
}

export interface RenderSnapshot {
	pngBase64: string;
	mimeType: "image/png";
	dimensions: PixelSize;
	/** JSON/text summary the renderer writes alongside (or synthesized). */
	digest: string;
}

export interface PanelFrame {
	revision: number;
	widthPx: number;
	heightPx: number;
	autoRotate: boolean;
	pngBase64: string;
}

export type PanelFailure = "launch" | "protocol" | "backend" | "output";

/** Bounds mirrored from codex-hd sidecar.rs. */
export const MAX_SIDECAR_BYTES = 64 * 1024;
export const MAX_STRUCTURE_BYTES = 64 * 1024 * 1024;
export const MAX_FRAME_BYTES = 40 * 1024 * 1024;
export const MAX_OVERLAYS = 256;

/**
 * TRUST BOUNDARY: kind → executable, from env/allowlist ONLY.
 *
 * Each kind has a dedicated env override and an allowlisted fallback name. The
 * sidecar's `kind` selects the row; untrusted sidecar data can never name the
 * binary. `molecule` preserves codex's `PROTEINVIEW_BIN` contract.
 */
const KIND_BINARY: Record<RendererKind, { env: string; fallback: string }> = {
	molecule: { env: "PROTEINVIEW_BIN", fallback: "proteinview" },
	chart: { env: "RENDER_CHART_BIN", fallback: "render-chart" },
	heatmap: { env: "RENDER_HEATMAP_BIN", fallback: "render-heatmap" },
	msa: { env: "RENDER_MSA_BIN", fallback: "render-msa" },
};

export function binaryForKind(kind: RendererKind, env: Record<string, string | undefined> = Bun.env): string {
	const entry = KIND_BINARY[kind];
	if (!entry) throw new Error(`render: unknown renderer kind: ${String(kind)}`);
	return env[entry.env] ?? entry.fallback;
}

if (import.meta.main) {
	// molecule honors PROTEINVIEW_BIN; falls back otherwise.
	console.assert(binaryForKind("molecule", {}) === "proteinview", "molecule fallback");
	console.assert(binaryForKind("molecule", { PROTEINVIEW_BIN: "/opt/pv" }) === "/opt/pv", "molecule env override");
	console.assert(binaryForKind("chart", {}) === "render-chart", "chart fallback");
	// Unknown kind (only reachable via a cast — data is validated to the union first) throws.
	let threw = false;
	try {
		binaryForKind("bogus" as RendererKind, {});
	} catch {
		threw = true;
	}
	console.assert(threw, "unknown kind rejected");
	console.log("render/types self-check ok");
}
