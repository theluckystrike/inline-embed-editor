import {
	type App,
	PluginSettingTab,
	type Setting,
	type SettingDefinitionItem,
	type SettingGroupItem,
} from 'obsidian';
import { sponsorsSettingItemsWithWhatPro } from './license/github-obsidian';
import { helloSettingItems } from './hello/settings';
import type InlineEmbedEditorPlugin from './main';
import { PRO_UI, proUpgradeUrl } from './pro';
import type { InlineEmbedEditorSettings } from './types';

export const DEFAULT_SETTINGS: InlineEmbedEditorSettings = {
	showLivePreviewButtons: true,
	showReadingViewButtons: true,
	preserveBoundaries: true,
	diffContextLines: 1,
	showStatusBar: true,
};

export function normalizeSettings(saved: unknown): InlineEmbedEditorSettings {
	const s =
		saved && typeof saved === 'object' && !Array.isArray(saved)
			? (saved as Record<string, unknown>)
			: {};

	const rawDiff =
		typeof s.diffContextLines === 'number'
			? s.diffContextLines
			: typeof s.diffContextLines === 'string'
				? Number(s.diffContextLines)
				: DEFAULT_SETTINGS.diffContextLines;
	const diffContextLines = rawDiff === 3 || rawDiff === 5 ? rawDiff : 1;

	return {
		showLivePreviewButtons:
			typeof s.showLivePreviewButtons === 'boolean'
				? s.showLivePreviewButtons
				: DEFAULT_SETTINGS.showLivePreviewButtons,
		showReadingViewButtons:
			typeof s.showReadingViewButtons === 'boolean'
				? s.showReadingViewButtons
				: DEFAULT_SETTINGS.showReadingViewButtons,
		preserveBoundaries:
			typeof s.preserveBoundaries === 'boolean'
				? s.preserveBoundaries
				: DEFAULT_SETTINGS.preserveBoundaries,
		diffContextLines,
		showStatusBar:
			typeof s.showStatusBar === 'boolean' ? s.showStatusBar : DEFAULT_SETTINGS.showStatusBar,
	};
}

export class InlineEmbedEditorSettingTab extends PluginSettingTab {
	declare plugin: InlineEmbedEditorPlugin;

	constructor(app: App, plugin: InlineEmbedEditorPlugin) {
		super(app, plugin);
		this.plugin = plugin;
	}

	getSettingDefinitions(): SettingDefinitionItem[] {
		return [...this.productSettingDefinitions(), ...helloSettingItems()];
	}

	productSettingDefinitions(): SettingDefinitionItem[] {
		const p = this.plugin;

		const proGroupItems: SettingGroupItem[] = [
			{
				name: 'Multi-embed batch outline editor',
				desc: 'Edit every embedded note, heading, and block in the active document from one sequential view (Pro).',
				action: () => {
					p.openBatchOutlineEditor();
				},
			},
			{
				name: 'Undo last embed edit',
				desc: `Restore source files from the most recent embed save (${p.undoStack.size()} available in this session, Pro).`,
				action: () => {
					void p.undoLastEdit();
				},
			},
		];

		if (!p.isProActive()) {
			proGroupItems.push({
				name: 'Upgrade overview',
				desc: 'Compare free and Pro features or sponsor to unlock batch outline editing, diff previews, multi-file undo, and extract to embed.',
				render: (setting: Setting) => {
					const link = setting.controlEl.createEl('a', {
						text: 'Upgrade to Pro',
						href: proUpgradeUrl('settings'),
						cls: 'iee-upgrade-link',
					});
					link.setAttr('target', '_blank');
					link.setAttr('rel', 'noopener noreferrer');
				},
			});
		}

		const items: SettingDefinitionItem[] = [
			{
				name: 'Show edit buttons in Live Preview',
				desc: 'Display a compact Edit in place button below Markdown note embeds in Live Preview.',
				control: {
					type: 'toggle',
					key: 'showLivePreviewButtons',
					defaultValue: DEFAULT_SETTINGS.showLivePreviewButtons,
				},
			},
			{
				name: 'Show edit buttons in Reading view',
				desc: 'Display an Edit in place button inside rendered Markdown embeds in Reading view.',
				control: {
					type: 'toggle',
					key: 'showReadingViewButtons',
					defaultValue: DEFAULT_SETTINGS.showReadingViewButtons,
				},
			},
			{
				name: 'Preserve heading and block boundaries',
				desc: 'Keep block ID anchors (^block-id) attached and warn when heading section levels change on save.',
				control: {
					type: 'toggle',
					key: 'preserveBoundaries',
					defaultValue: DEFAULT_SETTINGS.preserveBoundaries,
				},
			},
			{
				name: 'Diff context lines',
				desc: 'Number of unchanged surrounding lines shown in the Pro pre-save diff preview.',
				control: {
					type: 'dropdown',
					key: 'diffContextLines',
					defaultValue: String(DEFAULT_SETTINGS.diffContextLines),
					options: {
						'1': '1 line',
						'3': '3 lines',
						'5': '5 lines',
					},
				},
			},
			{
				name: 'Show status bar shortcut',
				desc: 'Show the quick-launch embed edit button and undo counter in the desktop status bar.',
				control: {
					type: 'toggle',
					key: 'showStatusBar',
					defaultValue: DEFAULT_SETTINGS.showStatusBar,
				},
			},
			{
				type: 'group',
				heading: 'Quick actions',
				items: [
					{
						name: 'Choose embedded note to edit',
						desc: 'Pick any Markdown embed in the active note and open the inline source editor.',
						action: () => {
							p.openEmbedPicker();
						},
					},
				],
			},
			{
				type: 'group',
				heading: 'Batch editing and undo (Pro)',
				items: proGroupItems,
			},
		];

		if (p.pro) {
			items.push(...sponsorsSettingItemsWithWhatPro(p.pro, PRO_UI, () => p.openWhatPro()));
		}

		return items;
	}

	getControlValue(key: string): unknown {
		if (key === 'diffContextLines') return String(this.plugin.settings.diffContextLines);
		if (key === 'showLivePreviewButtons') return this.plugin.settings.showLivePreviewButtons;
		if (key === 'showReadingViewButtons') return this.plugin.settings.showReadingViewButtons;
		if (key === 'preserveBoundaries') return this.plugin.settings.preserveBoundaries;
		if (key === 'showStatusBar') return this.plugin.settings.showStatusBar;
		return undefined;
	}

	async setControlValue(key: string, value: unknown): Promise<void> {
		await this.plugin.updateSetting(key, value);
	}
}
