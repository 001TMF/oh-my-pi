import { Effort, type Model } from "@oh-my-pi/pi-ai";
import { routeSelectListMouse, type SelectItem, SelectList, type SgrMouseEvent } from "@oh-my-pi/pi-tui";
import { parseModelString } from "../../../config/model-resolver";
import {
	buildBrowserItems,
	ModelBrowser,
	resolveRoleAssignments,
	sortModelItems,
} from "../../components/model-browser";
import { getSelectListTheme, theme } from "../../theme/theme";
import type { SetupScene, SetupSceneController, SetupSceneHost } from "./types";

/**
 * Friendly comfort tiers. Each is ONE model-role selector (effort carried via
 * the `:effort` suffix, so one tier = one selector = one write) plus the
 * matching global `defaultThinkingLevel` fallback. K3 caps at `high`.
 */
const TIERS = [
	{
		id: "quick",
		label: "Quick",
		hint: "Fast answers, lookups & formatting",
		selector: "kimi-code/kimi-k2-turbo-preview",
		effort: undefined,
	},
	{
		id: "balanced",
		label: "Balanced",
		hint: "K3 analysis, moderate reasoning",
		selector: "kimi-code/k3:medium",
		effort: Effort.Medium,
	},
	{
		id: "deep",
		label: "Deep",
		hint: "K3 at full depth — heavy analysis",
		selector: "kimi-code/k3:high",
		effort: Effort.High,
	},
] as const;

export const DEFAULT_TIER = "deep";
export { TIERS };

const ADVANCED = "__advanced__";
const MAX_VISIBLE_MODELS = 10;
/** ModelBrowser chrome: search row + blank above the list, blank + two detail rows below. */
const BROWSER_FRAME_ROWS = 5;

class TierSceneController implements SetupSceneController {
	title = "How deep should the AI think?";
	subtitle = "Pick a speed. You can change this anytime with /model.";
	#list: SelectList;
	#browser?: ModelBrowser;
	#status: string | undefined;
	#committing = false;
	#disposed = false;
	#listRowStart = 0;
	#browserRowStart = 2;

	constructor(private readonly host: SetupSceneHost) {
		const items: SelectItem[] = TIERS.map((tier, index) => ({
			value: tier.id,
			label: `${index + 1}  ${tier.label}`,
			description: tier.hint,
		}));
		items.push({
			value: ADVANCED,
			label: `${TIERS.length + 1}  Advanced — pick a specific model`,
			description: "Browse every model and effort",
		});
		this.#list = new SelectList(items, items.length, getSelectListTheme());
		const defaultIndex = TIERS.findIndex(tier => tier.id === DEFAULT_TIER);
		this.#list.setSelectedIndex(defaultIndex >= 0 ? defaultIndex : 0);
		this.#list.onSelect = item => {
			if (item.value === ADVANCED) {
				this.#enterAdvanced();
				return;
			}
			const tier = TIERS.find(candidate => candidate.id === item.value);
			if (tier) void this.#commitTier(tier);
		};
		this.#list.onCancel = () => host.finish("skipped");
	}

	dispose(): void {
		this.#disposed = true;
	}

	invalidate(): void {
		if (this.#browser) this.#browser.invalidate();
		else this.#list.invalidate();
	}

	handleInput(data: string): void {
		if (this.#committing) return;
		if (this.#browser) {
			this.#browser.handleInput(data);
			return;
		}
		this.#list.handleInput(data);
	}

	routeMouse(event: SgrMouseEvent, line: number): void {
		if (this.#committing) return;
		if (this.#browser) {
			this.#browser.routeMouse(event, line - this.#browserRowStart);
			return;
		}
		routeSelectListMouse(this.#list, event, line - this.#listRowStart);
	}

	render(width: number, maxLines?: number): readonly string[] {
		if (this.#browser) {
			const lines = [
				this.#status ?? theme.fg("muted", "Type to search. Enter saves the highlighted model as your default."),
				"",
			];
			const budget = maxLines === undefined ? MAX_VISIBLE_MODELS : maxLines - lines.length - BROWSER_FRAME_ROWS;
			this.#browser.setMaxVisible(Math.max(1, Math.min(MAX_VISIBLE_MODELS, budget)));
			this.#browserRowStart = lines.length;
			lines.push(...this.#browser.render(width));
			return lines;
		}
		const lines = [
			this.#status ?? theme.fg("muted", "Deep is the default. Pick a speed, or open Advanced for the full list."),
			"",
		];
		this.#listRowStart = lines.length;
		lines.push(...this.#list.render(width));
		return lines;
	}

	#enterAdvanced(): void {
		const browser = new ModelBrowser(this.host.ctx.settings);
		browser.onActivate = item => {
			void this.#commit(item.model, item.selector);
		};
		browser.onCancel = () => {
			// Back out of Advanced to the friendly tier list.
			this.#browser = undefined;
			this.#status = undefined;
			this.host.requestRender();
		};
		this.#browser = browser;
		this.#syncBrowser();
		this.#status = theme.fg("muted", "Discovering available models…");
		this.host.requestRender();
		void this.#refreshBrowser();
	}

	#syncBrowser(): void {
		const browser = this.#browser;
		if (!browser) return;
		const registry = this.host.ctx.session.modelRegistry;
		const available = registry.getAvailable();
		const roles = resolveRoleAssignments(this.host.ctx.settings, registry.getAll(), available);
		const storage = this.host.ctx.settings.getStorage();
		const items = buildBrowserItems(available);
		sortModelItems(items, { roles, mruOrder: storage?.getModelUsageOrder() ?? [] });
		browser.setRoles(roles);
		browser.setMruOrder(storage?.getModelUsageOrder() ?? []);
		browser.setPerfStats(storage?.getModelPerf() ?? new Map());
		browser.setItems(items);
		const current = this.host.ctx.session.model;
		if (current) {
			const selector = `${current.provider}/${current.id}`;
			browser.setCurrentSelector(selector);
			browser.selectSelector(selector);
		}
	}

	async #refreshBrowser(): Promise<void> {
		try {
			await this.host.ctx.session.modelRegistry.refresh("online-if-uncached");
			if (this.#disposed || !this.#browser) return;
			this.#syncBrowser();
			this.#status = undefined;
			this.host.requestRender();
		} catch (error) {
			if (this.#disposed) return;
			this.#status = theme.fg("error", error instanceof Error ? error.message : String(error));
			this.host.requestRender();
		}
	}

	async #commitTier(tier: (typeof TIERS)[number]): Promise<void> {
		const parsed = parseModelString(tier.selector);
		const available = this.host.ctx.session.modelRegistry.getAvailable();
		const model = parsed
			? available.find(candidate => candidate.provider === parsed.provider && candidate.id === parsed.id)
			: undefined;
		if (!model) {
			this.#status = theme.fg("error", `${tier.selector} isn't available yet — try Advanced to pick a model.`);
			this.host.requestRender();
			return;
		}
		await this.#commit(model, tier.selector, tier.effort);
	}

	/** Mirrors the old model scene's write; effort is set only for tier picks. */
	async #commit(model: Model, selector: string, effort?: Effort): Promise<void> {
		if (this.#committing) return;
		this.#committing = true;
		this.#status = theme.fg("muted", `Saving ${selector} as your default…`);
		this.host.requestRender();
		try {
			const projectScope = this.host.ctx.settings.get("modelRoleStorage") === "project";
			await this.host.ctx.session.setModel(model, "default", { selector, persist: !projectScope });
			if (projectScope) this.host.ctx.settings.setProjectModelRole("default", selector);
			if (effort) this.host.ctx.settings.set("defaultThinkingLevel", effort);
			await this.host.ctx.settings.flush();
			if (!this.#disposed) this.host.finish("done");
		} catch (error) {
			if (this.#disposed) return;
			this.#committing = false;
			this.#status = theme.fg("error", error instanceof Error ? error.message : String(error));
			this.host.requestRender();
		}
	}
}

/** Friendly model+effort step. Absorbs the raw model picker behind an Advanced row. */
export const tierSetupScene: SetupScene = {
	id: "tier",
	title: "How deep should the AI think?",
	minVersion: 2,
	mount: host => new TierSceneController(host),
};
