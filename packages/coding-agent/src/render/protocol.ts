/**
 * Panel wire protocol — port of codex-hd `protein_view_panel/protocol.rs`.
 *
 * `render-panel` v1: newline-delimited JSON over the renderer subprocess's
 * stdin/stdout, the same transport shape as MCP stdio (`mcp/transports/stdio.ts`
 * — whose `writeFrame` the client reuses). Lines are bounded to 64 KB.
 */

export const PANEL_PROTOCOL = "render-panel";
export const PANEL_PROTOCOL_VERSION = 1;
export const MAX_NDJSON_BYTES = 64 * 1024;
export const SERVER_RESPONSE_TIMEOUT_MS = 15_000;
export const SERVER_READY_TIMEOUT_MS = 30_000;

export interface ServerFrame {
	path: string;
	mimeType: string;
	width: number;
	height: number;
}

export interface ServerState {
	structure: { chains: string[] };
	camera: { autoRotate: boolean };
	presentation: {
		currentChainIndex: number | null;
		vizMode: string;
		color: string;
		interface: boolean;
		interactions: boolean;
		ligands: boolean;
	};
}

export interface ServerReady {
	type: "ready";
	protocol: string;
	version: number;
	revision: number;
	state: ServerState;
	frame: ServerFrame;
}

export interface ServerResponse {
	type: "response";
	protocol: string;
	version: number;
	id: number;
	ok: boolean;
	revision: number;
	state?: ServerState;
	frame?: ServerFrame;
}

export type ServerMessage = ServerReady | ServerResponse;

export interface SuccessfulResponse {
	revision: number;
	state: ServerState;
	frame: ServerFrame;
}

export type ServerReply = { kind: "success"; response: SuccessfulResponse } | { kind: "rejected"; revision: number };

/** Parse one NDJSON line into a typed server message, or throw a protocol error. */
export function parseServerMessage(line: string): ServerMessage {
	let value: unknown;
	try {
		value = JSON.parse(line);
	} catch {
		throw new Error("render: protocol — malformed JSON");
	}
	if (typeof value !== "object" || value === null) throw new Error("render: protocol — not an object");
	const type = (value as { type?: unknown }).type;
	if (type !== "ready" && type !== "response") throw new Error("render: protocol — unknown message type");
	return value as ServerMessage;
}

/**
 * Validate a `response` against the expected request id and protocol handshake.
 * A `ok:false` reply intentionally omits state/frame (recoverable command error)
 * and leaves the authoritative state unchanged.
 */
export function successfulResponse(message: ServerMessage, expectedId: number): ServerReply {
	if (message.type !== "response") throw new Error("render: protocol — expected response");
	if (message.protocol !== PANEL_PROTOCOL || message.version !== PANEL_PROTOCOL_VERSION || message.id !== expectedId) {
		throw new Error("render: protocol — handshake/id mismatch");
	}
	if (!message.ok) return { kind: "rejected", revision: message.revision };
	if (!message.state || !message.frame) throw new Error("render: protocol — ok response missing state/frame");
	return { kind: "success", response: { revision: message.revision, state: message.state, frame: message.frame } };
}

/**
 * Bounded NDJSON line reader over a byte stream. Yields decoded lines (CR/LF and
 * blank lines stripped) and throws if any single line exceeds {@link MAX_NDJSON_BYTES}.
 */
export async function* readBoundedLines(
	stream: ReadableStream<Uint8Array>,
	maxBytes = MAX_NDJSON_BYTES,
): AsyncGenerator<string> {
	const reader = stream.getReader();
	const decoder = new TextDecoder();
	let buf = new Uint8Array(0);
	try {
		for (;;) {
			let nl = buf.indexOf(0x0a);
			while (nl === -1) {
				const { done, value } = await reader.read();
				if (done) return;
				if (value && value.length > 0) {
					const merged = new Uint8Array(buf.length + value.length);
					merged.set(buf);
					merged.set(value, buf.length);
					buf = merged;
					if (buf.indexOf(0x0a) === -1 && buf.length > maxBytes) {
						throw new Error("render: protocol — NDJSON line exceeds bound");
					}
				}
				nl = buf.indexOf(0x0a);
			}
			let line = buf.subarray(0, nl);
			buf = buf.subarray(nl + 1);
			if (line.length > maxBytes) throw new Error("render: protocol — NDJSON line exceeds bound");
			if (line.length > 0 && line[line.length - 1] === 0x0d) line = line.subarray(0, line.length - 1);
			if (line.length === 0) continue;
			yield decoder.decode(line);
		}
	} finally {
		reader.releaseLock();
	}
}

if (import.meta.main) {
	const ready = parseServerMessage(
		JSON.stringify({
			type: "ready",
			protocol: PANEL_PROTOCOL,
			version: 1,
			revision: 1,
			state: {
				structure: { chains: ["A"] },
				camera: { autoRotate: false },
				presentation: {
					currentChainIndex: null,
					vizMode: "cartoon",
					color: "chain",
					interface: false,
					interactions: false,
					ligands: false,
				},
			},
			frame: { path: "/tmp/f.png", mimeType: "image/png", width: 64, height: 64 },
		}),
	);
	console.assert(ready.type === "ready", "ready parses");

	const reply = successfulResponse(
		{
			type: "response",
			protocol: PANEL_PROTOCOL,
			version: 1,
			id: 7,
			ok: true,
			revision: 2,
			state: (ready as ServerReady).state,
			frame: (ready as ServerReady).frame,
		},
		7,
	);
	console.assert(reply.kind === "success" && reply.response.revision === 2, "response validates");

	let threw = false;
	try {
		successfulResponse({ type: "response", protocol: "x", version: 1, id: 7, ok: true, revision: 2 }, 7);
	} catch {
		threw = true;
	}
	console.assert(threw, "wrong protocol rejected");

	// Oversize line rejected.
	const big = new TextEncoder().encode(`${"x".repeat(MAX_NDJSON_BYTES + 10)}\n`);
	const stream = new ReadableStream<Uint8Array>({
		start(c) {
			c.enqueue(big);
			c.close();
		},
	});
	let boundThrew = false;
	try {
		for await (const _line of readBoundedLines(stream)) {
			// unreachable
		}
	} catch {
		boundThrew = true;
	}
	console.assert(boundThrew, "oversize line rejected");
	console.log("render/protocol self-check ok");
}
