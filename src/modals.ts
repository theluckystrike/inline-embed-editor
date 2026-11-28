import { type App, type Editor, Modal, Notice, type TFile } from 'obsidian';
import {
	applyEmbedEdit,
	extractEmbedSlice,
	planExtractSelection,
	previewEmbedEdit,
	suggestNoteNameFromSelection,
} from './engine';
import { proUpgradeUrl } from './pro';
import type {
	DiffRow,
	EmbedUndoEntry,
	ParsedEmbed,
	ProUpgradeSurface,
	UndoFileSnapshot,
} from './types';

export interface ResolvedEmbedItem {
	embed: ParsedEmbed;
	file: TFile;
	sourcePath: string;
}

export interface EmbedEditorHost {
	getPreserveBoundaries(): boolean;
	getDiffContextLines(): number;
	isProActive(): boolean;
	openWhatPro(): void;
	recordUndo(entry: EmbedUndoEntry): void;
	undoLastEdit(): Promise<void>;
	undoStackSize(): number;
}

export function scopeBadgeText(embed: ParsedEmbed): string {
	if (embed.kind === 'heading') return `Heading #${embed.headingPath.join('#')}`;
	if (embed.kind === 'block' && embed.blockId) return `Block ^${embed.blockId}`;
	return 'Full note';
}

export function renderProUpgradeCard(
	container: HTMLElement,
	surface: ProUpgradeSurface,
	title: string,
	desc: string,
	onWhatPro: () => void,
): HTMLElement {
	const card = container.createDiv({ cls: 'iee-pro-card', attr: { 'data-surface': surface } });
	card.createDiv({ cls: 'iee-pro-card-title', text: title });
	card.createDiv({ cls: 'iee-pro-card-desc', text: desc });
	const actions = card.createDiv({ cls: 'iee-pro-card-actions' });
	const upgradeLink = actions.createEl('a', {
		text: 'Upgrade to Pro',
		href: proUpgradeUrl(surface),
		cls: 'iee-pro-card-link',
	});
	upgradeLink.setAttr('target', '_blank');
	upgradeLink.setAttr('rel', 'noopener noreferrer');
	const previewBtn = actions.createEl('button', {
		text: 'What Pro adds',
		cls: 'iee-btn-secondary',
		attr: { type: 'button', 'data-action': 'what-pro' },
	});
	previewBtn.addEventListener('click', () => onWhatPro());
	return card;
}

export function renderDiffGrid(container: HTMLElement, rows: DiffRow[]): void {
	container.empty();
	if (rows.length === 0) {
		container.createDiv({ cls: 'iee-diff-empty', text: 'No differences to preview.' });
		return;
	}
	const grid = container.createDiv({ cls: 'iee-diff-grid' });
	const header = grid.createDiv({ cls: 'iee-diff-row iee-diff-header' });
	header.createSpan({ cls: 'iee-diff-col-title', text: 'Original source' });
	header.createSpan({ cls: 'iee-diff-col-title', text: 'Updated source' });

	for (const row of rows) {
		const rowEl = grid.createDiv({ cls: `iee-diff-row iee-diff-${row.kind}` });
		const left = rowEl.createDiv({ cls: 'iee-diff-cell iee-diff-left' });
		left.createSpan({
			cls: 'iee-diff-ln',
			text: row.leftLineNumber !== null ? String(row.leftLineNumber) : '',
		});
		left.createSpan({ cls: 'iee-diff-code', text: row.leftText });

		const right = rowEl.createDiv({ cls: 'iee-diff-cell iee-diff-right' });
		right.createSpan({
			cls: 'iee-diff-ln',
			text: row.rightLineNumber !== null ? String(row.rightLineNumber) : '',
		});
		right.createSpan({ cls: 'iee-diff-code', text: row.rightText });
	}
}

export class SingleEmbedEditorModal extends Modal {
	private readonly item: ResolvedEmbedItem;
	private readonly host: EmbedEditorHost;
	private readonly onCloseCallback?: () => void;
	private originalSlice = '';
	private editedText = '';
	private showDiff = false;
	private conflictMessage: string | null = null;
	private diffContainerEl: HTMLElement | null = null;
	private statusEl: HTMLElement | null = null;
	private conflictBannerEl: HTMLElement | null = null;
	private isSaving = false;

	constructor(
		app: App,
		item: ResolvedEmbedItem,
		host: EmbedEditorHost,
		onCloseCallback?: () => void,
	) {
		super(app);
		this.item = item;
		this.host = host;
		this.onCloseCallback = onCloseCallback;
	}

	onOpen(): void {
		this.modalEl.addClass('iee-modal');
		void this.loadAndRender();
	}

	onClose(): void {
		this.contentEl.empty();
		this.onCloseCallback?.();
	}

	private async loadAndRender(): Promise<void> {
		this.contentEl.empty();
		let sourceText = '';
		try {
			sourceText = await this.app.vault.read(this.item.file);
		} catch {
			this.contentEl.createEl('p', {
				cls: 'iee-error',
				text: `Could not read ${this.item.file.path}.`,
			});
			return;
		}

		const slice = extractEmbedSlice(sourceText, this.item.embed);
		if (!slice.ok) {
			this.contentEl.createEl('h3', { text: 'Edit embedded source' });
			this.contentEl.createEl('p', { cls: 'iee-error', text: slice.error });
			return;
		}

		this.originalSlice = slice.rawSlice;
		this.editedText = slice.editableText;
		this.conflictMessage = null;
		this.renderEditor();
	}

	private renderEditor(): void {
		const { contentEl } = this;
		contentEl.empty();

		const header = contentEl.createDiv({ cls: 'iee-modal-header' });
		header.createEl('h3', { text: this.item.file.path, cls: 'iee-modal-title' });
		const badges = header.createDiv({ cls: 'iee-badges' });
		badges.createSpan({ cls: 'iee-scope-badge', text: scopeBadgeText(this.item.embed) });
		if (this.host.getPreserveBoundaries() && this.item.embed.kind !== 'note') {
			badges.createSpan({ cls: 'iee-guard-badge', text: 'Boundary guard on' });
		}

		this.conflictBannerEl = contentEl.createDiv({ cls: 'iee-conflict-banner iee-is-hidden' });
		this.renderConflictBanner();

		const textarea = contentEl.createEl('textarea', {
			cls: 'iee-textarea',
			attr: {
				rows: '14',
				'aria-label': 'Embedded source content',
				spellcheck: 'true',
			},
		});
		textarea.value = this.editedText;
		textarea.addEventListener('input', () => {
			this.editedText = textarea.value;
			this.updateDiffPreview();
		});
		textarea.addEventListener('keydown', (e) => {
			if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
				e.preventDefault();
				void this.saveEdit(false);
			}
		});

		this.statusEl = contentEl.createDiv({ cls: 'iee-status-line' });
		this.diffContainerEl = contentEl.createDiv({ cls: 'iee-diff-wrap' });
		this.updateDiffPreview();

		const footer = contentEl.createDiv({ cls: 'iee-modal-footer' });
		const leftControls = footer.createDiv({ cls: 'iee-footer-left' });

		const diffBtn = leftControls.createEl('button', {
			text: this.host.isProActive()
				? this.showDiff
					? 'Hide diff preview'
					: 'Preview diff'
				: 'Preview diff (Pro)',
			cls: 'iee-btn-secondary',
			attr: { type: 'button', 'data-action': 'toggle-diff' },
		});
		diffBtn.addEventListener('click', () => {
			this.showDiff = !this.showDiff;
			if (this.host.isProActive()) {
				diffBtn.setText(this.showDiff ? 'Hide diff preview' : 'Preview diff');
			}
			this.updateDiffPreview();
		});

		if (this.host.undoStackSize() > 0) {
			const undoBtn = leftControls.createEl('button', {
				text: this.host.isProActive() ? 'Undo last save' : 'Undo last save (Pro)',
				cls: 'iee-btn-secondary',
				attr: { type: 'button', 'data-action': 'undo-last' },
			});
			undoBtn.addEventListener('click', () => {
				void this.host.undoLastEdit();
			});
		}

		const rightControls = footer.createDiv({ cls: 'iee-footer-right' });
		const cancelBtn = rightControls.createEl('button', {
			text: 'Cancel',
			cls: 'iee-btn-secondary',
			attr: { type: 'button', 'data-action': 'cancel' },
		});
		cancelBtn.addEventListener('click', () => this.close());

		const saveBtn = rightControls.createEl('button', {
			text: 'Save to source',
			cls: 'mod-cta iee-btn-primary',
			attr: { type: 'button', 'data-action': 'save' },
		});
		saveBtn.addEventListener('click', () => {
			void this.saveEdit(false);
		});

		textarea.focus();
	}

	private renderConflictBanner(): void {
		const banner = this.conflictBannerEl;
		if (!banner) return;
		banner.empty();
		if (!this.conflictMessage) {
			banner.addClass('iee-is-hidden');
			return;
		}
		banner.removeClass('iee-is-hidden');
		banner.createDiv({ cls: 'iee-conflict-text', text: this.conflictMessage });
		const actions = banner.createDiv({ cls: 'iee-conflict-actions' });
		const reloadBtn = actions.createEl('button', {
			text: 'Reload latest source',
			cls: 'iee-btn-secondary',
			attr: { type: 'button', 'data-action': 'reload-source' },
		});
		reloadBtn.addEventListener('click', () => {
			void this.loadAndRender();
		});
		const forceBtn = actions.createEl('button', {
			text: 'Force overwrite',
			cls: 'mod-warning iee-btn-warning',
			attr: { type: 'button', 'data-action': 'force-save' },
		});
		forceBtn.addEventListener('click', () => {
			void this.saveEdit(true);
		});
	}

	private updateDiffPreview(): void {
		const preview = previewEmbedEdit(this.originalSlice, this.editedText, this.item.embed, {
			preserveBoundaries: this.host.getPreserveBoundaries(),
			diffContextLines: this.host.getDiffContextLines(),
		});
		this.statusEl?.setText(preview.boundaryWarnings.join(' '));

		const container = this.diffContainerEl;
		if (!container) return;
		container.empty();
		if (!this.showDiff) return;

		if (!this.host.isProActive()) {
			renderProUpgradeCard(
				container,
				'diff',
				'Pre-save diff preview is a Pro feature',
				'Inspect line-by-line changes and heading or block boundary checks before writing back to the source note.',
				() => this.host.openWhatPro(),
			);
			return;
		}

		renderDiffGrid(container, preview.diffRows);
	}

	private async saveEdit(forceOverwrite: boolean): Promise<void> {
		if (this.isSaving) return;
		this.isSaving = true;
		let beforeFull = '';
		let afterFull = '';
		let outcome: ReturnType<typeof applyEmbedEdit> | null = null;

		try {
			await this.app.vault.process(this.item.file, (currentData) => {
				beforeFull = currentData;
				afterFull = currentData;
				const applied = applyEmbedEdit(
					currentData,
					this.originalSlice,
					this.editedText,
					this.item.embed,
					{
						forceOverwrite,
						preserveBoundaries: this.host.getPreserveBoundaries(),
					},
				);
				outcome = applied;
				if (!applied.ok) {
					return currentData;
				}
				afterFull = applied.nextSource;
				return applied.nextSource;
			});
		} catch {
			this.isSaving = false;
			new Notice(`Could not save changes to ${this.item.file.path}.`);
			return;
		}
		this.isSaving = false;

		const finalOutcome = outcome as ReturnType<typeof applyEmbedEdit> | null;
		if (!finalOutcome) return;

		if (!finalOutcome.ok) {
			this.conflictMessage = finalOutcome.error;
			this.renderConflictBanner();
			new Notice(finalOutcome.error);
			return;
		}

		if (finalOutcome.changed) {
			this.host.recordUndo({
				label: `Edit ${this.item.file.basename}${this.item.embed.subpath}`,
				timestamp: Date.now(),
				files: [
					{
						path: this.item.file.path,
						beforeContent: beforeFull,
						afterContent: afterFull,
					},
				],
			});
		}

		const warnSuffix =
			finalOutcome.boundaryWarnings.length > 0 ? ` ${finalOutcome.boundaryWarnings[0]}` : '';
		new Notice(
			finalOutcome.changed
				? `Saved changes to ${this.item.file.path}.${warnSuffix}`
				: `No changes to save in ${this.item.file.path}.`,
		);
		this.close();
	}
}

export class EmbedPickerModal extends Modal {
	private readonly items: ResolvedEmbedItem[];
	private readonly onPick: (item: ResolvedEmbedItem) => void;
	private readonly onCloseCallback?: () => void;

	constructor(
		app: App,
		items: ResolvedEmbedItem[],
		onPick: (item: ResolvedEmbedItem) => void,
		onCloseCallback?: () => void,
	) {
		super(app);
		this.items = items;
		this.onPick = onPick;
		this.onCloseCallback = onCloseCallback;
	}

	onOpen(): void {
		this.modalEl.addClass('iee-picker-modal');
		const { contentEl } = this;
		contentEl.empty();
		contentEl.createEl('h3', { text: 'Choose embedded note to edit' });

		if (this.items.length === 0) {
			contentEl.createEl('p', { text: 'No resolved Markdown embeds were found in the active note.' });
			return;
		}

		const list = contentEl.createDiv({ cls: 'iee-picker-list' });
		for (const item of this.items) {
			const row = list.createEl('button', {
				cls: 'iee-picker-item',
				attr: { type: 'button', 'data-target': item.file.path },
			});
			row.createSpan({ cls: 'iee-picker-path', text: `${item.file.path}${item.embed.subpath}` });
			row.createSpan({ cls: 'iee-scope-badge', text: scopeBadgeText(item.embed) });
			row.addEventListener('click', () => {
				this.close();
				this.onPick(item);
			});
		}
	}

	onClose(): void {
		this.contentEl.empty();
		this.onCloseCallback?.();
	}
}

interface BatchItemState {
	item: ResolvedEmbedItem;
	originalSlice: string;
	editedText: string;
	showDiff: boolean;
	error: string | null;
	textareaEl?: HTMLTextAreaElement;
	refreshCardUi?: () => void;
}

export class BatchOutlineEditorModal extends Modal {
	private readonly items: ResolvedEmbedItem[];
	private readonly activeFileName: string;
	private readonly host: EmbedEditorHost;
	private readonly onCloseCallback?: () => void;
	private states: BatchItemState[] = [];
	private resultSummaryEl: HTMLElement | null = null;
	private isSaving = false;

	constructor(
		app: App,
		activeFileName: string,
		items: ResolvedEmbedItem[],
		host: EmbedEditorHost,
		onCloseCallback?: () => void,
	) {
		super(app);
		this.activeFileName = activeFileName;
		this.items = items;
		this.host = host;
		this.onCloseCallback = onCloseCallback;
	}

	onOpen(): void {
		this.modalEl.addClass('iee-batch-modal');
		void this.loadAllAndRender();
	}

	onClose(): void {
		this.contentEl.empty();
		this.onCloseCallback?.();
	}

	private async loadAllAndRender(): Promise<void> {
		const { contentEl } = this;
		contentEl.empty();
		contentEl.createEl('h3', { text: `Batch outline editor (${this.activeFileName})` });

		if (!this.host.isProActive()) {
			contentEl.createEl('p', {
				text: `Found ${this.items.length} embedded Markdown item${this.items.length === 1 ? '' : 's'} in ${this.activeFileName}.`,
			});
			const previewList = contentEl.createEl('ul', { cls: 'iee-batch-preview-list' });
			for (const item of this.items) {
				previewList.createEl('li', {
					text: `${item.file.path}${item.embed.subpath} (${scopeBadgeText(item.embed)})`,
				});
			}
			renderProUpgradeCard(
				contentEl,
				'batch',
				'Multi-embed batch outline editor is a Pro feature',
				'Edit every embed in a master document sequentially in one unified view, preview diffs, and save all changed source files atomically.',
				() => this.host.openWhatPro(),
			);
			return;
		}

		this.states = [];
		for (const item of this.items) {
			try {
				const content = await this.app.vault.read(item.file);
				const slice = extractEmbedSlice(content, item.embed);
				if (!slice.ok) {
					this.states.push({
						item,
						originalSlice: '',
						editedText: '',
						showDiff: false,
						error: slice.error,
					});
				} else {
					this.states.push({
						item,
						originalSlice: slice.rawSlice,
						editedText: slice.editableText,
						showDiff: false,
						error: null,
					});
				}
			} catch {
				this.states.push({
					item,
					originalSlice: '',
					editedText: '',
					showDiff: false,
					error: `Could not read ${item.file.path}.`,
				});
			}
		}

		this.renderBatchView();
	}

	private renderBatchView(): void {
		const { contentEl } = this;
		contentEl.empty();
		contentEl.createEl('h3', { text: `Batch outline editor (${this.activeFileName})` });

		if (this.states.length === 0) {
			contentEl.createEl('p', { text: 'No resolved Markdown embeds were found in the active note.' });
			return;
		}

		const list = contentEl.createDiv({ cls: 'iee-batch-list' });

		this.states.forEach((st, idx) => {
			const card = list.createDiv({
				cls: 'iee-batch-card',
				attr: { 'data-embed-index': String(idx), 'data-target': st.item.file.path },
			});
			const cardHeader = card.createDiv({ cls: 'iee-batch-card-header' });
			cardHeader.createSpan({
				cls: 'iee-batch-card-title',
				text: `${idx + 1}. ${st.item.file.path}${st.item.embed.subpath}`,
			});
			cardHeader.createSpan({ cls: 'iee-scope-badge', text: scopeBadgeText(st.item.embed) });
			const dirtyBadge = cardHeader.createSpan({
				cls: 'iee-dirty-badge iee-is-hidden',
				text: 'Modified',
			});

			if (st.error) {
				card.createDiv({ cls: 'iee-error', text: st.error });
				return;
			}

			const textarea = card.createEl('textarea', {
				cls: 'iee-textarea iee-batch-textarea',
				attr: {
					rows: '6',
					'data-embed-index': String(idx),
					'aria-label': `Edit ${st.item.file.path}${st.item.embed.subpath}`,
				},
			});
			textarea.value = st.editedText;
			st.textareaEl = textarea;

			const statusLine = card.createDiv({ cls: 'iee-status-line' });
			const diffWrap = card.createDiv({ cls: 'iee-diff-wrap' });
			const diffToggle = cardHeader.createEl('button', {
				text: 'Diff',
				cls: 'iee-btn-secondary iee-btn-compact',
				attr: { type: 'button', 'data-action': 'batch-diff', 'data-embed-index': String(idx) },
			});

			const refreshCardUi = () => {
				const isDirty = st.editedText !== st.originalSlice;
				if (isDirty) dirtyBadge.removeClass('iee-is-hidden');
				else dirtyBadge.addClass('iee-is-hidden');

				const preview = previewEmbedEdit(st.originalSlice, st.editedText, st.item.embed, {
					preserveBoundaries: this.host.getPreserveBoundaries(),
					diffContextLines: this.host.getDiffContextLines(),
				});
				statusLine.setText(preview.boundaryWarnings.join(' '));

				if (st.showDiff) {
					renderDiffGrid(diffWrap, preview.diffRows);
				} else {
					diffWrap.empty();
				}
			};
			st.refreshCardUi = refreshCardUi;

			textarea.addEventListener('input', () => {
				st.editedText = textarea.value;
				refreshCardUi();
			});

			diffToggle.addEventListener('click', () => {
				st.showDiff = !st.showDiff;
				diffToggle.setText(st.showDiff ? 'Hide diff' : 'Diff');
				refreshCardUi();
			});
		});

		this.resultSummaryEl = contentEl.createDiv({ cls: 'iee-result-summary' });

		const footer = contentEl.createDiv({ cls: 'iee-modal-footer' });
		const cancelBtn = footer.createEl('button', {
			text: 'Close',
			cls: 'iee-btn-secondary',
			attr: { type: 'button', 'data-action': 'cancel' },
		});
		cancelBtn.addEventListener('click', () => this.close());

		const saveAllBtn = footer.createEl('button', {
			text: 'Save all changed embeds',
			cls: 'mod-cta iee-btn-primary',
			attr: { type: 'button', 'data-action': 'save-all' },
		});
		saveAllBtn.addEventListener('click', () => {
			void this.saveAll();
		});
	}

	private async saveAll(): Promise<void> {
		if (this.isSaving) return;
		this.isSaving = true;

		const changedStates = this.states.filter(
			(s) => !s.error && s.editedText !== s.originalSlice,
		);
		if (changedStates.length === 0) {
			this.isSaving = false;
			this.resultSummaryEl?.setText('No modified embeds to save.');
			new Notice('No modified embeds to save.');
			return;
		}

		// Group edits by target file path so multiple embeds from the same file apply cleanly
		const byFile = new Map<string, BatchItemState[]>();
		for (const st of changedStates) {
			const list = byFile.get(st.item.file.path) ?? [];
			list.push(st);
			byFile.set(st.item.file.path, list);
		}

		const undoSnapshots: UndoFileSnapshot[] = [];
		const allWarnings: string[] = [];
		let savedFiles = 0;
		let conflictFiles = 0;

		for (const [path, fileEdits] of byFile) {
			const targetFile = fileEdits[0]!.item.file;
			let beforeContent = '';
			let afterContent = '';
			let fileConflict = false;
			let fileChanged = false;
			const appliedSlices = new Map<BatchItemState, { afterSlice: string; warnings: string[] }>();

			try {
				await this.app.vault.process(targetFile, (currentData) => {
					beforeContent = currentData;
					afterContent = currentData;
					fileConflict = false;
					fileChanged = false;
					appliedSlices.clear();
					let working = currentData;
					for (const st of fileEdits) {
						const applied = applyEmbedEdit(
							working,
							st.originalSlice,
							st.editedText,
							st.item.embed,
							{
								forceOverwrite: false,
								preserveBoundaries: this.host.getPreserveBoundaries(),
							},
						);
						if (!applied.ok) {
							fileConflict = true;
							return currentData;
						}
						working = applied.nextSource;
						if (applied.changed) fileChanged = true;
						appliedSlices.set(st, {
							afterSlice: applied.afterSlice,
							warnings: applied.boundaryWarnings,
						});
					}
					afterContent = working;
					return working;
				});
			} catch {
				conflictFiles += 1;
				continue;
			}

			if (fileConflict) {
				conflictFiles += 1;
				continue;
			}

			if (fileChanged) {
				savedFiles += 1;
				undoSnapshots.push({ path, beforeContent, afterContent });
				for (const st of fileEdits) {
					const info = appliedSlices.get(st);
					const nextSlice = info ? info.afterSlice : st.editedText;
					if (info && info.warnings.length > 0) {
						allWarnings.push(...info.warnings);
					}
					st.originalSlice = nextSlice;
					st.editedText = nextSlice;
					if (st.textareaEl) {
						st.textareaEl.value = nextSlice;
					}
					st.refreshCardUi?.();
				}
			}
		}

		this.isSaving = false;

		if (undoSnapshots.length > 0) {
			this.host.recordUndo({
				label: `Batch edit ${savedFiles} file${savedFiles === 1 ? '' : 's'} from ${this.activeFileName}`,
				timestamp: Date.now(),
				files: undoSnapshots,
			});
		}

		const warnPart =
			allWarnings.length > 0 ? ` ${allWarnings[0]}` : '';
		const summary =
			conflictFiles > 0
				? `Saved ${savedFiles} file${savedFiles === 1 ? '' : 's'}; skipped ${conflictFiles} with external conflicts.${warnPart}`
				: `Saved ${savedFiles} file${savedFiles === 1 ? '' : 's'} atomically.${warnPart}`;
		this.resultSummaryEl?.setText(summary);
		new Notice(summary);
	}
}

export class ExtractToEmbedModal extends Modal {
	private readonly editor: Editor;
	private readonly activeFile: TFile;
	private readonly host: EmbedEditorHost;
	private readonly onCloseCallback?: () => void;
	private targetName: string;
	private blockId = '';

	constructor(
		app: App,
		editor: Editor,
		activeFile: TFile,
		host: EmbedEditorHost,
		onCloseCallback?: () => void,
	) {
		super(app);
		this.editor = editor;
		this.activeFile = activeFile;
		this.host = host;
		this.onCloseCallback = onCloseCallback;
		this.targetName = suggestNoteNameFromSelection(editor.getSelection());
	}

	onOpen(): void {
		this.modalEl.addClass('iee-extract-modal');
		const { contentEl } = this;
		contentEl.empty();
		contentEl.createEl('h3', { text: 'Extract selection to embed' });

		if (!this.host.isProActive()) {
			renderProUpgradeCard(
				contentEl,
				'extract',
				'Extract selection to embed is a Pro feature',
				'Create a new Markdown note from the selected text and replace the selection with an embed link in one step.',
				() => this.host.openWhatPro(),
			);
			return;
		}

		const selection = this.editor.getSelection();
		if (!selection.trim()) {
			contentEl.createEl('p', {
				cls: 'iee-error',
				text: 'Select non-empty text in the active note before extracting.',
			});
			return;
		}

		const nameRow = contentEl.createDiv({ cls: 'iee-form-row' });
		nameRow.createEl('label', { text: 'New note name or path', cls: 'iee-label' });
		const nameInput = nameRow.createEl('input', {
			cls: 'iee-input iee-extract-name',
			attr: { type: 'text', value: this.targetName },
		});

		const blockRow = contentEl.createDiv({ cls: 'iee-form-row' });
		blockRow.createEl('label', { text: 'Optional block ID (without ^)', cls: 'iee-label' });
		const blockInput = blockRow.createEl('input', {
			cls: 'iee-input iee-extract-block',
			attr: { type: 'text', placeholder: 'e.g. key-summary' },
		});

		const previewEl = contentEl.createDiv({ cls: 'iee-extract-preview' });
		const updatePreview = () => {
			const folder = this.activeFile.parent?.path ?? '';
			const candidate =
				this.targetName.includes('/') || !folder
					? this.targetName
					: `${folder}/${this.targetName}`;
			const plan = planExtractSelection(selection, 0, selection.length, candidate, {
				blockId: this.blockId,
			});
			if (plan.ok) {
				previewEl.setText(`Will create ${plan.targetPath} and insert ${plan.embedSyntax}`);
			} else {
				previewEl.setText(plan.error);
			}
		};
		updatePreview();

		nameInput.addEventListener('input', () => {
			this.targetName = nameInput.value;
			updatePreview();
		});
		blockInput.addEventListener('input', () => {
			this.blockId = blockInput.value;
			updatePreview();
		});

		const footer = contentEl.createDiv({ cls: 'iee-modal-footer' });
		const cancelBtn = footer.createEl('button', {
			text: 'Cancel',
			cls: 'iee-btn-secondary',
			attr: { type: 'button', 'data-action': 'cancel' },
		});
		cancelBtn.addEventListener('click', () => this.close());

		const createBtn = footer.createEl('button', {
			text: 'Extract and embed',
			cls: 'mod-cta iee-btn-primary',
			attr: { type: 'button', 'data-action': 'extract' },
		});
		createBtn.addEventListener('click', () => {
			void this.executeExtract();
		});

		nameInput.focus();
		nameInput.select();
	}

	onClose(): void {
		this.contentEl.empty();
		this.onCloseCallback?.();
	}

	private async executeExtract(): Promise<void> {
		const selection = this.editor.getSelection();
		const folder = this.activeFile.parent?.path ?? '';
		const candidate =
			this.targetName.includes('/') || !folder
				? this.targetName
				: `${folder}/${this.targetName}`;

		const plan = planExtractSelection(selection, 0, selection.length, candidate, {
			blockId: this.blockId,
		});
		if (!plan.ok) {
			new Notice(plan.error);
			return;
		}

		if (this.app.vault.getAbstractFileByPath(plan.targetPath)) {
			new Notice(`A file already exists at ${plan.targetPath}. Choose a different name.`);
			return;
		}

		// Ensure parent folder exists if nested path was supplied
		const lastSlash = plan.targetPath.lastIndexOf('/');
		if (lastSlash > 0) {
			const parentDir = plan.targetPath.slice(0, lastSlash);
			if (!this.app.vault.getAbstractFileByPath(parentDir)) {
				try {
					await this.app.vault.createFolder(parentDir);
				} catch {
					// Folder may already exist
				}
			}
		}

		try {
			await this.app.vault.create(plan.targetPath, plan.newNoteContent);
		} catch {
			new Notice(`Could not create ${plan.targetPath}.`);
			return;
		}

		this.editor.replaceSelection(plan.embedSyntax);
		new Notice(`Extracted selection to ${plan.targetPath}.`);
		this.close();
	}
}
