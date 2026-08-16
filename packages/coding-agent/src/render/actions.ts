/**
 * Panel actions — port of codex-hd `protein_view_panel/actions.rs`.
 *
 * `PanelAction` → NDJSON request; keyboard → action; coalescing queue; and
 * sidecar→server desired-state reconciliation. Keys map from omp's decoded key
 * names (`packages/tui/src/keys.ts`), not crossterm `KeyCode`.
 */

import type { ServerState } from "./protocol";
import type { OverlaySpec, RenderSidecar } from "./types";

export type PanelAction =
	| { type: "render" }
	| { type: "resize"; width: number; height: number }
	| { type: "rotate"; axis: "x" | "y" | "z"; delta: number }
	| { type: "pan"; dx: number; dy: number }
	| { type: "zoom"; direction: "in" | "out" }
	| { type: "reset" }
	| { type: "fit" }
	| { type: "cycleColor" }
	| { type: "cycleViz" }
	| { type: "selectChain"; direction: "prev" | "next" }
	| { type: "setChain"; chain: string }
	| { type: "toggle"; command: string }
	| { type: "setViz"; mode: string }
	| { type: "setColor"; color: string }
	| { type: "setToggle"; command: string; enabled: boolean }
	| { type: "setOverlays"; overlays: OverlaySpec[] };

const ROTATE_CLAMP = 1.2;
const PAN_CLAMP = 240;
const MAX_QUEUE = 64;

/** Serialize an action to its NDJSON request object. */
export function requestFor(action: PanelAction, id: number): Record<string, unknown> {
	const base = { version: 1, id };
	switch (action.type) {
		case "render":
			return { ...base, command: "render" };
		case "resize":
			return { ...base, command: "resize", width: action.width, height: action.height };
		case "rotate":
			return { ...base, command: "rotate", axis: action.axis, delta: action.delta };
		case "pan":
			return { ...base, command: "pan", dx: action.dx, dy: action.dy };
		case "zoom":
			return { ...base, command: "zoom", direction: action.direction };
		case "reset":
			return { ...base, command: "reset" };
		case "fit":
			return { ...base, command: "fit" };
		case "cycleColor":
			return { ...base, command: "cycle_color" };
		case "cycleViz":
			return { ...base, command: "cycle_viz" };
		case "selectChain":
			return { ...base, command: "select_chain", direction: action.direction };
		case "setChain":
			return { ...base, command: "set_chain", chain: action.chain };
		case "toggle":
			return { ...base, command: action.command };
		case "setViz":
			return { ...base, command: "set_viz", mode: action.mode };
		case "setColor":
			return { ...base, command: "set_color", color: action.color };
		case "setToggle":
			return { ...base, command: action.command, enabled: action.enabled };
		case "setOverlays":
			return { ...base, command: "set_residue_colors", residues: action.overlays };
	}
}

/** Map a decoded key name (arrows/hjkl/wasd/…) to an action, or null. */
export function actionForKey(key: string): PanelAction | null {
	switch (key) {
		case "left":
		case "h":
			return { type: "rotate", axis: "y", delta: -0.12 };
		case "right":
		case "l":
			return { type: "rotate", axis: "y", delta: 0.12 };
		case "down":
		case "j":
			return { type: "rotate", axis: "x", delta: 0.12 };
		case "up":
		case "k":
			return { type: "rotate", axis: "x", delta: -0.12 };
		case "u":
			return { type: "rotate", axis: "z", delta: -0.12 };
		case "i":
			return { type: "rotate", axis: "z", delta: 0.12 };
		case "+":
		case "=":
			return { type: "zoom", direction: "in" };
		case "-":
			return { type: "zoom", direction: "out" };
		case "w":
			return { type: "pan", dx: 0, dy: -18 };
		case "a":
			return { type: "pan", dx: -18, dy: 0 };
		case "s":
			return { type: "pan", dx: 0, dy: 18 };
		case "d":
			return { type: "pan", dx: 18, dy: 0 };
		case "r":
			return { type: "reset" };
		case "c":
			return { type: "cycleColor" };
		case "v":
			return { type: "cycleViz" };
		case "[":
			return { type: "selectChain", direction: "prev" };
		case "]":
			return { type: "selectChain", direction: "next" };
		case "f":
			return { type: "toggle", command: "toggle_interface" };
		case "I":
			return { type: "toggle", command: "toggle_interactions" };
		case "g":
			return { type: "toggle", command: "toggle_ligands" };
		case "space":
		case " ":
			return { type: "toggle", command: "toggle_auto_rotate" };
		case "0":
			return { type: "fit" };
		default:
			return null;
	}
}

function clamp(value: number, limit: number): number {
	return Math.max(-limit, Math.min(limit, value));
}

/**
 * Append `action` to `pending`, coalescing: a lone `render` collapses to one;
 * consecutive same-axis rotates and consecutive pans merge (clamped). Drops
 * once the queue is full.
 */
export function enqueueAction(pending: PanelAction[], action: PanelAction): void {
	if (action.type === "render") {
		if (pending.length === 0) pending.push(action);
		return;
	}
	// Drop any queued render — a state-changing action supersedes it.
	for (let i = pending.length - 1; i >= 0; i--) {
		if (pending[i].type === "render") pending.splice(i, 1);
	}
	const back = pending[pending.length - 1];
	if (back?.type === "rotate" && action.type === "rotate" && back.axis === action.axis) {
		back.delta = clamp(back.delta + action.delta, ROTATE_CLAMP);
		return;
	}
	if (back?.type === "pan" && action.type === "pan") {
		back.dx = clamp(back.dx + action.dx, PAN_CLAMP);
		back.dy = clamp(back.dy + action.dy, PAN_CLAMP);
		return;
	}
	if (pending.length < MAX_QUEUE) pending.push(action);
}

export function resizeAction(width: number, height: number): PanelAction {
	return { type: "resize", width, height };
}

/**
 * Reconcile the validated sidecar's desired presentation/overlays against the
 * server's reported state, producing the setup actions. Molecule-shaped: reads
 * `presentation.mode` / `presentation.color` / interface + overlay intent.
 * ponytail: only `molecule` presentation keys are reconciled today; other kinds
 * apply overlays only — extend when their state schema exists.
 * @throws when a requested interface chain is not present in the structure.
 */
export function setupActions(sidecar: RenderSidecar, state: ServerState): PanelAction[] {
	const actions: PanelAction[] = [];
	const p = sidecar.presentation;

	const mode = p.mode;
	if (mode && mode !== "auto" && mode !== state.presentation.vizMode) {
		actions.push({ type: "setViz", mode });
	}
	const color = p.color;
	if (color && color !== state.presentation.color) {
		actions.push({ type: "setColor", color });
	}

	const interfaceChain = p.interface_chain;
	if (interfaceChain) {
		const index = state.structure.chains.indexOf(interfaceChain);
		if (index === -1) throw new Error("render: setup — interface chain not in structure");
		if (state.presentation.currentChainIndex !== index) {
			actions.push({ type: "setChain", chain: interfaceChain });
		}
	}
	const desiredInterface = interfaceChain !== undefined;
	if (desiredInterface !== state.presentation.interface) {
		actions.push({ type: "setToggle", command: "set_interface", enabled: desiredInterface });
	}
	const showInteractions = p.show_interactions === "true";
	if (showInteractions !== state.presentation.interactions) {
		actions.push({ type: "setToggle", command: "set_interactions", enabled: showInteractions });
	}
	const showLigands = p.show_ligands === "true";
	if (showLigands !== state.presentation.ligands) {
		actions.push({ type: "setToggle", command: "set_ligands", enabled: showLigands });
	}
	if (sidecar.overlays && sidecar.overlays.length > 0) {
		actions.push({ type: "setOverlays", overlays: sidecar.overlays });
	}
	return actions;
}

if (import.meta.main) {
	// rotate+rotate merges and clamps.
	const q: PanelAction[] = [];
	for (let i = 0; i < 20; i++) enqueueAction(q, { type: "rotate", axis: "y", delta: 0.12 });
	console.assert(q.length === 1 && q[0].type === "rotate", "rotates merge to one");
	console.assert(q[0].type === "rotate" && Math.abs(q[0].delta - 1.2) < 1e-9, "rotate clamps to 1.2");

	// pan+pan merges.
	const q2: PanelAction[] = [];
	enqueueAction(q2, { type: "pan", dx: 18, dy: 0 });
	enqueueAction(q2, { type: "pan", dx: 18, dy: 0 });
	console.assert(q2.length === 1 && q2[0].type === "pan" && q2[0].dx === 36, "pans merge");

	// render collapses / is superseded.
	const q3: PanelAction[] = [];
	enqueueAction(q3, { type: "render" });
	enqueueAction(q3, { type: "render" });
	console.assert(q3.length === 1, "renders collapse to one");
	enqueueAction(q3, { type: "zoom", direction: "in" });
	console.assert(q3.length === 1 && q3[0].type === "zoom", "state action supersedes render");

	console.assert(actionForKey("left")?.type === "rotate", "left rotates");
	console.assert(actionForKey("q") === null, "unmapped key null");
	console.assert(requestFor({ type: "zoom", direction: "in" }, 3).command === "zoom", "zoom request");
	console.log("render/actions self-check ok");
}
