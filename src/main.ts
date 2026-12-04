import { MarkdownView, type Modal, Notice, Plugin, TFile } from 'obsidian';
import type { SponsorsManager } from './license/index';
import {
	WHAT_PRO_TITLE,
	createGitHubSponsors,
	type WhatProModal,
} from './license/github-obsidian';
import { setupHello } from './hello/index';
import { liveEmbedButtonExtension, refreshLiveEmbedViews } from './editor-extension';
import {
	EmbedUndoStack,
	findEmbedAtOffset,
	findEmbedOnLine,
	parseMarkdownEmbeds,
} from './engine';
import {
	BatchOutlineEditorModal,
	type EmbedEditorHost,
	EmbedPickerModal,
	ExtractToEmbedModal,
	type ResolvedEmbedItem,
	SingleEmbedEditorModal,
} from './modals';
import { SPONSORS, bindPro, bindWhatPro, isPro, proNotice, resetPro } from './pro';
import {
	attachReadingEmbedOverlays,
	cleanupReadingEmbedOverlays,
	syncReadingEmbedOverlays,
} from './reading-overlay';
import {
	DEFAULT_SETTINGS,
	InlineEmbedEditorSettingTab,
	normalizeSettings,
} from './settings';
import type { EmbedUndoEntry, InlineEmbedEditorSettings, ParsedEmbed } from './types';
import { openWhatPro } from './what-pro';
import WHATS_NEW from './whats-new.json';

const PRO_TICK_MS = 6 * 60 * 60 * 1000;

function asRecord(value: unknown): Record<string, unknown> {
	return typeof value === 'object' && value !== null && !Array.isArray(value)
		? { ...(value as Record<string, unknown>) }
		: {};
}

export default class InlineEmbedEditorPlugin extends Plugin {
	settings: InlineEmbedEditorSettings = { ...DEFAULT_SETTINGS };
	pro: SponsorsManager | null = null;
	undoStack = new EmbedUndoStack();
	private settingTab: InlineEmbedEditorSettingTab | null = null;
	private statusBarEl: HTMLElement | null = null;
	private unloaded = false;
	private saveChain: Promise<void> = Promise.resolve();
	private rawSaved: Record<string, unknown> = {};
	private openModals = new Set<Modal>();

	async onload(): Promise<void> {
		this.unloaded = false;
		setupHello(this, WHATS_NEW);
		await this.loadSettings();
		if (this.unloaded) return;

		const pro = createGitHubSponsors(this.app, this.manifest.id, SPONSORS, this);
		pro.init();
		this.pro = pro;
		bindPro(pro);
		bindWhatPro(() => this.openWhatPro());
		this.register(
			pro.onChange(() => {
				this.settingTab?.update();
				this.updateStatusBar();
			}),
		);

		this.settingTab = new InlineEmbedEditorSettingTab(this.app, this);
		this.addSettingTab(this.settingTab);

		this.registerEditorExtension(
			liveEmbedButtonExtension({
				isEnabled: () => this.settings.showLivePreviewButtons,
				onEditEmbed: (embed) => {
					const activeFile = this.app.workspace.getActiveFile();
					if (!activeFile) return;
					this.openEmbedEditorForParsed(embed, activeFile.path);
				},
			}),
		);

		this.registerMarkdownPostProcessor((el, ctx) => {
			attachReadingEmbedOverlays(this.app, el, ctx, {
				...this.editorHost(),
				showReadingViewButtons: () => this.settings.showReadingViewButtons,
			});
		});

		this.statusBarEl = this.addStatusBarItem();
		this.statusBarEl.addClass('iee-status-bar');
		this.registerDomEvent(this.statusBarEl, 'click', () => {
			this.openEmbedPicker();
		});
		this.updateStatusBar();

		this.addCommand({
			id: 'edit-embed-at-cursor',
			name: 'Edit embedded note at cursor',
			callback: () => {
				this.editEmbedAtCursor();
			},
		});

		this.addCommand({
			id: 'pick-embed-to-edit',
			name: 'Choose embedded note to edit',
			callback: () => {
				this.openEmbedPicker();
			},
		});

		this.addCommand({
			id: 'batch-edit-embeds',
			name: 'Edit all embeds in active note',
			callback: () => {
				this.openBatchOutlineEditor();
			},
		});

		this.addCommand({
			id: 'extract-selection-to-embed',
			name: 'Extract selection to embed',
			callback: () => {
				this.openExtractSelectionModal();
			},
		});

		this.addCommand({
			id: 'undo-last-embed-edit',
			name: 'Undo last embed edit',
			callback: () => {
				void this.undoLastEdit();
			},
		});

		this.addCommand({
			id: 'toggle-inline-buttons',
			name: 'Toggle inline embed edit buttons',
			callback: () => {
				void this.toggleInlineButtons();
			},
		});

		this.addCommand({
			id: 'upgrade-to-pro',
			name: 'Upgrade to Pro',
			callback: () => {
				this.upgradeToPro();
			},
		});

		this.addCommand({
			id: 'what-pro-adds',
			name: WHAT_PRO_TITLE,
			callback: () => {
				this.openWhatPro();
			},
		});

		this.app.workspace.onLayoutReady(() => {
			if (this.unloaded) return;
			void pro.refresh();
			this.registerInterval(window.setInterval(() => void pro.refresh(), PRO_TICK_MS));
		});
	}

	onunload(): void {
		this.unloaded = true;
		for (const modal of Array.from(this.openModals)) {
			modal.close();
		}
		this.openModals.clear();
		cleanupReadingEmbedOverlays();
		this.undoStack.clear();
		resetPro();
	}

	isProActive(): boolean {
		return isPro();
	}

	openWhatPro(): WhatProModal {
		const modal = openWhatPro(this.app, this.pro, this.manifest.id, this.manifest.name);
		this.openModals.add(modal);
		modal.setCloseCallback(() => {
			this.openModals.delete(modal);
		});
		return modal;
	}

	private upgradeToPro(): void {
		if (isPro()) {
			new Notice('Pro is already active.');
			return;
		}
		this.openWhatPro();
	}

	private editorHost(): EmbedEditorHost {
		return {
			getPreserveBoundaries: () => this.settings.preserveBoundaries,
			getDiffContextLines: () => this.settings.diffContextLines,
			isProActive: () => this.isProActive(),
			openWhatPro: () => {
				this.openWhatPro();
			},
			recordUndo: (entry: EmbedUndoEntry) => {
				this.undoStack.push(entry);
				this.updateStatusBar();
				this.settingTab?.update();
			},
			undoLastEdit: () => this.undoLastEdit(),
			undoStackSize: () => this.undoStack.size(),
		};
	}

	private resolveParsedEmbed(embed: ParsedEmbed, sourcePath: string): ResolvedEmbedItem | null {
		const file = this.app.metadataCache.getFirstLinkpathDest(embed.target, sourcePath);
		if (!file || !(file instanceof TFile) || file.extension !== 'md') {
			return null;
		}
		return { embed, file, sourcePath };
	}

	private getActiveNoteAndText(): { file: TFile; text: string; view: MarkdownView | null } | null {
		const view = this.app.workspace.getActiveViewOfType(MarkdownView);
		const file = view?.file ?? this.app.workspace.getActiveFile();
		if (!file || file.extension !== 'md') return null;
		if (view?.editor) {
			return { file, text: view.editor.getValue(), view };
		}
		return { file, text: '', view: null };
	}

	private async collectResolvedEmbedsInActiveNote(): Promise<{
		file: TFile;
		items: ResolvedEmbedItem[];
	} | null> {
		const active = this.getActiveNoteAndText();
		if (!active) {
			new Notice('Open a Markdown note first.');
			return null;
		}
		const text = active.text || (await this.app.vault.read(active.file));
		const parsed = parseMarkdownEmbeds(text);
		const items: ResolvedEmbedItem[] = [];
		for (const embed of parsed) {
			const resolved = this.resolveParsedEmbed(embed, active.file.path);
			if (resolved) items.push(resolved);
		}
		return { file: active.file, items };
	}

	private openSingleModal(item: ResolvedEmbedItem): SingleEmbedEditorModal {
		const modal = new SingleEmbedEditorModal(this.app, item, this.editorHost(), () => {
			this.openModals.delete(modal);
		});
		this.openModals.add(modal);
		modal.open();
		return modal;
	}

	openEmbedEditorForParsed(embed: ParsedEmbed, sourcePath: string): void {
		const resolved = this.resolveParsedEmbed(embed, sourcePath);
		if (!resolved) {
			new Notice(`Could not resolve embedded note "${embed.target}".`);
			return;
		}
		this.openSingleModal(resolved);
	}

	editEmbedAtCursor(): void {
		const view = this.app.workspace.getActiveViewOfType(MarkdownView);
		const file = view?.file ?? this.app.workspace.getActiveFile();
		if (!file) {
			new Notice('Open a Markdown note first.');
			return;
		}

		if (view?.editor) {
			const text = view.editor.getValue();
			const cursor = view.editor.getCursor();
			const offset = view.editor.posToOffset(cursor);
			const found = findEmbedAtOffset(text, offset) ?? findEmbedOnLine(text, cursor.line);
			if (found) {
				this.openEmbedEditorForParsed(found, file.path);
				return;
			}
		}

		// Fallback: open picker if cursor is not on an embed
		this.openEmbedPicker();
	}

	openEmbedPicker(): void {
		void (async () => {
			const collected = await this.collectResolvedEmbedsInActiveNote();
			if (!collected) return;
			if (collected.items.length === 0) {
				new Notice('No resolved Markdown embeds were found in the active note.');
				return;
			}
			if (collected.items.length === 1) {
				this.openSingleModal(collected.items[0]!);
				return;
			}
			const modal = new EmbedPickerModal(
				this.app,
				collected.items,
				(picked) => this.openSingleModal(picked),
				() => {
					this.openModals.delete(modal);
				},
			);
			this.openModals.add(modal);
			modal.open();
		})();
	}

	openBatchOutlineEditor(): void {
		void (async () => {
			const collected = await this.collectResolvedEmbedsInActiveNote();
			if (!collected) return;
			if (collected.items.length === 0) {
				new Notice('No resolved Markdown embeds were found in the active note.');
				return;
			}
			const modal = new BatchOutlineEditorModal(
				this.app,
				collected.file.name,
				collected.items,
				this.editorHost(),
				() => {
					this.openModals.delete(modal);
				},
			);
			this.openModals.add(modal);
			modal.open();
		})();
	}

	openExtractSelectionModal(): void {
		const view = this.app.workspace.getActiveViewOfType(MarkdownView);
		if (!view || !view.file || !view.editor) {
			new Notice('Open a Markdown note in edit mode and select text to extract.');
			return;
		}
		if (!view.editor.getSelection().trim()) {
			new Notice('Select non-empty text before extracting to an embed.');
			return;
		}
		const modal = new ExtractToEmbedModal(
			this.app,
			view.editor,
			view.file,
			this.editorHost(),
			() => {
				this.openModals.delete(modal);
			},
		);
		this.openModals.add(modal);
		modal.open();
	}

	async undoLastEdit(): Promise<void> {
		if (!this.isProActive()) {
			proNotice('One-click undo across source files requires Pro.');
			return;
		}
		const entry = this.undoStack.pop();
		if (!entry) {
			new Notice('No embed edits to undo in this session.');
			return;
		}

		let restored = 0;
		let conflicts = 0;
		let missing = 0;

		for (const snap of entry.files) {
			const abstract = this.app.vault.getAbstractFileByPath(snap.path);
			if (!abstract || !(abstract instanceof TFile)) {
				missing += 1;
				continue;
			}
			let matched = false;
			try {
				await this.app.vault.process(abstract, (current) => {
					matched = false;
					if (current !== snap.afterContent) {
						return current;
					}
					matched = true;
					return snap.beforeContent;
				});
			} catch {
				conflicts += 1;
				continue;
			}
			if (matched) restored += 1;
			else conflicts += 1;
		}

		this.updateStatusBar();
		this.settingTab?.update();

		const parts = [`Restored ${restored} file${restored === 1 ? '' : 's'}`];
		if (conflicts > 0) parts.push(`${conflicts} skipped due to external edits`);
		if (missing > 0) parts.push(`${missing} missing`);
		new Notice(`${parts.join(', ')}.`);
	}

	private async toggleInlineButtons(): Promise<void> {
		const next = !(
			this.settings.showLivePreviewButtons && this.settings.showReadingViewButtons
		);
		this.settings = {
			...this.settings,
			showLivePreviewButtons: next,
			showReadingViewButtons: next,
		};
		await this.saveSettings();
		refreshLiveEmbedViews();
		syncReadingEmbedOverlays(this.settings.showReadingViewButtons);
		this.settingTab?.update();
		new Notice(next ? 'Inline embed edit buttons shown.' : 'Inline embed edit buttons hidden.');
	}

	updateStatusBar(): void {
		if (!this.statusBarEl) return;
		if (!this.settings.showStatusBar) {
			this.statusBarEl.addClass('iee-is-hidden');
			return;
		}
		this.statusBarEl.removeClass('iee-is-hidden');
		const undoCount = this.undoStack.size();
		this.statusBarEl.setText(
			undoCount > 0 ? `Embed edit (${undoCount} undo)` : 'Embed edit',
		);
	}

	async updateSetting(key: string, value: unknown): Promise<void> {
		const next: Record<string, unknown> = { ...this.settings };
		next[key] = value;
		this.settings = normalizeSettings(next);
		await this.saveSettings();
		refreshLiveEmbedViews();
		syncReadingEmbedOverlays(this.settings.showReadingViewButtons);
		this.updateStatusBar();
	}

	async loadSettings(): Promise<void> {
		const loaded = asRecord(await this.loadData());
		this.rawSaved = loaded;
		this.settings = normalizeSettings(loaded);
	}

	saveSettings(): Promise<void> {
		const snapshot: InlineEmbedEditorSettings = { ...this.settings };
		const next = this.saveChain.then(async () => {
			const disk = asRecord(await this.loadData());
			const base = Object.keys(disk).length > 0 ? disk : this.rawSaved;
			const merged: Record<string, unknown> = { ...base, ...snapshot };
			await this.saveData(merged);
			this.rawSaved = merged;
		});
		this.saveChain = next.catch(() => undefined);
		return next;
	}
}

export const NOTEMODS_TIER2_META = { cutoff: '2026-12-04T00:00:00Z', oneTimeTier: 690565, monthlyTier: 690564, oneTimeUsd: 29, monthlyUsd: 9 };
