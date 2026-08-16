/**
 * render() tool — one-shot kernel snapshot.
 *
 * Validates the `<png>.render.json` sidecar adjacent to a renderer output, then
 * re-renders through the trusted kind→binary at a requested resolution and
 * returns the PNG inline (via the existing static image path) plus a text
 * digest. With `interactive:true` and a UI present, it instead mounts the live
 * {@link RenderPanel} as a focused overlay (server-driven frames + key routing).
 */

import * as path from "node:path";
import type { AgentTool, AgentToolContext, AgentToolResult, AgentToolUpdateCallback } from "@oh-my-pi/pi-agent-core";
import type { ImageContent, TextContent } from "@oh-my-pi/pi-ai";
import { type } from "arktype";
import { RenderPanel } from "../modes/components/render-panel";
import { snapshot } from "../render/client";
import { validateSidecar } from "../render/sidecar";
import type { ToolSession } from ".";
import type { OutputMeta } from "./output-meta";
import { ToolError } from "./tool-errors";
import { toolResult } from "./tool-result";

const renderSchema = type({
	path: type("string").describe(
		"absolute path to a renderer output PNG that has an adjacent <png>.render.json sidecar (schema render-live-v1)",
	),
	"widthPx?": type("number").describe("snapshot width in pixels (default 1024)"),
	"heightPx?": type("number").describe("snapshot height in pixels (default 768)"),
	"interactive?": type("boolean").describe("open a live interactive panel instead of a one-shot snapshot"),
});

interface RenderToolDetails {
	meta?: OutputMeta;
}

export class RenderTool implements AgentTool<typeof renderSchema, RenderToolDetails> {
	readonly name = "render";
	readonly label = "Render";
	readonly loadMode = "discoverable";
	readonly description =
		"Render a molecule/chart/heatmap/msa output to an inline image from a `<png>.render.json` sidecar. " +
		"Untrusted sidecars only name a `kind`; the executable is resolved from a trusted allowlist.";
	readonly parameters = renderSchema;

	constructor(private readonly session: ToolSession) {}

	async execute(
		_toolCallId: string,
		params: typeof renderSchema.infer,
		signal?: AbortSignal,
		_onUpdate?: AgentToolUpdateCallback<RenderToolDetails>,
		_context?: AgentToolContext,
	): Promise<AgentToolResult<RenderToolDetails>> {
		const abs = path.isAbsolute(params.path) ? params.path : path.resolve(this.session.cwd, params.path);
		const sidecar = validateSidecar(abs);
		if (!sidecar) {
			throw new ToolError(
				`No valid render sidecar for ${abs} (expected ${abs}.render.json with schema "render-live-v1").`,
			);
		}
		if (params.interactive && _context?.hasUI && _context.ui) {
			const ui = _context.ui;
			let close: (() => void) | undefined;
			const onAbort = () => close?.();
			signal?.addEventListener("abort", onAbort, { once: true });
			try {
				await ui.custom<void>(
					(tui, theme, _keybindings, done) => {
						close = done;
						return new RenderPanel(tui, theme, sidecar, done);
					},
					{ overlay: true },
				);
			} finally {
				signal?.removeEventListener("abort", onAbort);
			}
			return toolResult<RenderToolDetails>({})
				.content([
					{ type: "text", text: `render(${sidecar.kind}) ${sidecar.source} · interactive session ended` },
				])
				.sourcePath(abs)
				.done();
		}

		const size = {
			widthPx: Math.max(64, Math.min(4096, Math.trunc(params.widthPx ?? 1024))),
			heightPx: Math.max(64, Math.min(4096, Math.trunc(params.heightPx ?? 768))),
		};
		const snap = await snapshot(sidecar, size, signal);
		const content: Array<TextContent | ImageContent> = [
			{
				type: "text",
				text: `render(${sidecar.kind}) ${sidecar.source} · ${snap.dimensions.widthPx}x${snap.dimensions.heightPx}\n${snap.digest}`,
			},
			{ type: "image", data: snap.pngBase64, mimeType: "image/png" },
		];
		return toolResult<RenderToolDetails>({}).content(content).sourcePath(abs).done();
	}
}
