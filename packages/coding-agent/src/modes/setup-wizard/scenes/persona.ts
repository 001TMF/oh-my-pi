import { routeSelectListMouse, type SelectItem, SelectList, type SgrMouseEvent } from "@oh-my-pi/pi-tui";
import { clearPluginRootsAndCaches, resolveOrDefaultProjectRegistryPath } from "../../../discovery/helpers";
import {
	getInstalledPluginsRegistryPath,
	getMarketplacesCacheDir,
	getMarketplacesRegistryPath,
	getPluginsCacheDir,
	MarketplaceManager,
} from "../../../extensibility/plugins/marketplace";
import { getSelectListTheme, theme } from "../../theme/theme";
import type { SetupScene, SetupSceneController, SetupSceneHost } from "./types";

/**
 * Kimi-only pins written for every persona (the product ships one roster;
 * personas differ only by which bundle they install). Offline write — never
 * fails. The tier scene runs next and overwrites `default` with the user's
 * comfort tier, so this is just a coherent baseline.
 */
const KIMI_PINS = {
	default: "kimi-code/k3:high",
	task: "kimi-code/kimi-k2-turbo-preview",
	smol: "kimi-code/kimi-k2-turbo-preview",
} as const;

const PERSONAS: readonly { id: string; label: string }[] = [
	{ id: "rnaseq", label: "Bulk RNA-seq / gene expression" },
	{ id: "singlecell", label: "Single-cell / spatial" },
	{ id: "genetics", label: "Genetics, variants & GWAS" },
	{ id: "proteomics", label: "Proteomics / mass-spec" },
	{ id: "binder", label: "Protein & binder design" },
	{ id: "general", label: "A bit of everything / not sure" },
];

const CONFIRM_YES = "yes";
const CONFIRM_SKIP = "skip";

class PersonaSceneController implements SetupSceneController {
	title = "What do you work on?";
	subtitle = "We'll tune the models and tools for your field. This stays local.";
	#phase: "pick" | "confirm" | "installing" = "pick";
	#list: SelectList;
	#confirm?: SelectList;
	#status: string | undefined;
	#busy = false;
	#disposed = false;
	#listRowStart = 0;
	#pendingBundleId = "";
	#pendingLabel = "";

	constructor(private readonly host: SetupSceneHost) {
		const items: SelectItem[] = PERSONAS.map((persona, index) => ({
			value: persona.id,
			label: `${index + 1}  ${persona.label}`,
		}));
		this.#list = new SelectList(items, items.length, getSelectListTheme());
		this.#list.onSelect = item => {
			void this.#choosePersona(String(item.value));
		};
		this.#list.onCancel = () => host.finish("skipped");
	}

	dispose(): void {
		this.#disposed = true;
	}

	invalidate(): void {
		this.#activeList()?.invalidate();
	}

	handleInput(data: string): void {
		if (this.#busy) return;
		this.#activeList()?.handleInput(data);
	}

	routeMouse(event: SgrMouseEvent, line: number): void {
		if (this.#busy) return;
		const list = this.#activeList();
		if (list) routeSelectListMouse(list, event, line - this.#listRowStart);
	}

	render(width: number): readonly string[] {
		if (this.#phase === "installing") {
			return [this.#status ?? theme.fg("muted", "Setting things up…")];
		}
		const intro =
			this.#phase === "confirm"
				? theme.fg("muted", `The ${this.#pendingLabel} toolkit adds tailored skills. Install it now?`)
				: theme.fg("muted", "Choose the closest match. You can change it later with /onboarding.");
		const lines = [this.#status ?? intro, ""];
		this.#listRowStart = lines.length;
		const list = this.#activeList();
		if (list) lines.push(...list.render(width));
		return lines;
	}

	#activeList(): SelectList | undefined {
		if (this.#phase === "confirm") return this.#confirm;
		if (this.#phase === "pick") return this.#list;
		return undefined;
	}

	/** Write pins offline (cannot fail), then branch on a configured bundle mapping. */
	async #choosePersona(id: string): Promise<void> {
		if (this.#busy) return;
		this.#busy = true;
		const projectScope = this.host.ctx.settings.get("modelRoleStorage") === "project";
		const writeRole = (role: keyof typeof KIMI_PINS): void => {
			// Only seed a role the user hasn't set — never clobber an existing choice
			// (a returning user upgrading v1->v2 must keep any customized task/smol/default).
			if (this.host.ctx.settings.getModelRole(role) !== undefined) return;
			if (projectScope) this.host.ctx.settings.setProjectModelRole(role, KIMI_PINS[role]);
			else this.host.ctx.settings.setModelRole(role, KIMI_PINS[role]);
		};
		writeRole("default");
		writeRole("task");
		writeRole("smol");
		this.host.ctx.settings.set("bio.persona", id);
		try {
			await this.host.ctx.settings.flush();
		} catch {
			// Disk/permission failure — pins are best-effort; never crash onboarding.
		}

		// Bundle mapping is read from config (seeded in the schema), never
		// hardcoded here — so it composes before the marketplace is published.
		const personas = this.host.ctx.settings.get("bio.personas");
		const bundleId = personas?.[id]?.bundleId;
		if (!bundleId) {
			this.host.finish("done");
			return;
		}

		this.#pendingBundleId = bundleId;
		this.#pendingLabel = PERSONAS.find(persona => persona.id === id)?.label ?? id;
		const confirm = new SelectList(
			[
				{ value: CONFIRM_YES, label: `Yes, set up the ${this.#pendingLabel} toolkit (needs internet)` },
				{ value: CONFIRM_SKIP, label: "Skip for now" },
			],
			2,
			getSelectListTheme(),
		);
		confirm.onSelect = item => {
			if (item.value === CONFIRM_YES) void this.#installBundle();
			else this.host.finish("done");
		};
		confirm.onCancel = () => this.host.finish("done");
		this.#confirm = confirm;
		this.#phase = "confirm";
		this.#busy = false;
		this.host.requestRender();
	}

	async #installBundle(): Promise<void> {
		if (this.#busy) return;
		this.#busy = true;
		this.#phase = "installing";
		this.#status = theme.fg("muted", `Setting up the ${this.#pendingLabel} toolkit…  (Ctrl+C to skip)`);
		this.host.requestRender();

		const source = this.host.ctx.settings.get("bio.marketplaceSource") || "001TMF/omb-marketplace";
		try {
			const manager = new MarketplaceManager({
				marketplacesRegistryPath: getMarketplacesRegistryPath(),
				installedRegistryPath: getInstalledPluginsRegistryPath(),
				projectInstalledRegistryPath: await resolveOrDefaultProjectRegistryPath(this.host.ctx.settings.getCwd()),
				marketplacesCacheDir: getMarketplacesCacheDir(),
				pluginsCacheDir: getPluginsCacheDir(),
				clearPluginRootsCache: clearPluginRootsAndCaches,
			});
			const entries = await manager.listMarketplaces();
			if (!entries.some(entry => entry.sourceUri === source || entry.name === source)) {
				try {
					await manager.addMarketplace(source);
				} catch (error) {
					// A concurrent add or a re-run leaves it already registered — benign.
					const message = error instanceof Error ? error.message : String(error);
					if (!/already exists/i.test(message)) throw error;
				}
			}
			await manager.installPlugin(this.#pendingBundleId, "omb-marketplace", { scope: "user" });
		} catch {
			// Offline, repo 404, or catalog absent — pins already landed, so degrade
			// softly and let the user add the toolkit later. Never block onboarding.
			this.#status = theme.fg("error", `Skipped the toolkit — add it later with /marketplace add ${source}`);
			this.host.requestRender();
			if (!this.#disposed) await Bun.sleep(1200);
		}
		if (!this.#disposed) this.host.finish("done");
	}
}

/** "What do you work on?" — writes Kimi pins + persona, best-effort bundle install. */
export const personaSetupScene: SetupScene = {
	id: "persona",
	title: "What do you work on?",
	minVersion: 2,
	mount: host => new PersonaSceneController(host),
};
