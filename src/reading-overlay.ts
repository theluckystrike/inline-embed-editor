import {
	type App,
	type MarkdownPostProcessorContext,
	MarkdownRenderChild,
	Notice,
	TFile,
} from 'obsidian';
import {
	applyEmbedEdit,
	extractEmbedSlice,
	parseMarkdownEmbeds,
	previewEmbedEdit,
} from './engine';
import {
	type EmbedEditorHost,
	renderDiffGrid,
	renderProUpgradeCard,
	scopeBadgeText,
} from './modals';
import type { ParsedEmbed } from './types';

export interface ReadingOverlayHost extends EmbedEditorHost {
	showReadingViewButtons(): boolean;
}

class ReadingEmbedOverlayChild extends MarkdownRenderChild {
	private readonly toolbarEl: HTMLElement;
	private readonly editBtn: HTMLButtonElement;
	private panelEl: HTMLElement | null = null;
	private isLoadingPanel = false;
	private disposed = false;

	constructor(
		containerEl: HTMLElement,
		private readonly app: App,
		private readonly targetFile: TFile,
		private readonly parsed: ParsedEmbed,
		private readonly host: ReadingOverlayHost,
	) {
		super(containerEl);

		const doc = containerEl.ownerDocument;
		const toolbar = doc.createElement('div');
		toolbar.classList.add('iee-embed-toolbar');
		if (!host.showReadingViewButtons()) {
			toolbar.classList.add('iee-is-hidden');
		}

		const badge = doc.createElement('span');
		badge.classList.add('iee-scope-badge');
		badge.textContent = `${targetFile.basename}${parsed.subpath} (${scopeBadgeText(parsed)})`;
		toolbar.appendChild(badge);

		const editBtn = doc.createElement('button');
		editBtn.type = 'button';
		editBtn.classList.add('iee-embed-edit-btn');
		editBtn.dataset.action = 'inline-edit';
		editBtn.textContent = 'Edit in place';
		toolbar.appendChild(editBtn);

		this.toolbarEl = toolbar;
		this.editBtn = editBtn;

		this.registerDomEvent(editBtn, 'click', (e) => {
			e.preventDefault();
			e.stopPropagation();
			if (this.disposed) return;
			if (this.panelEl) {
				this.closePanel();
				return;
			}
			if (this.isLoadingPanel) return;
			this.editBtn.textContent = 'Close inline editor';
			void this.mountInlinePanel();
		});

		containerEl.prepend(toolbar);
		activeOverlays.add(this);
	}

	syncVisibility(show: boolean): void {
		if (this.disposed) return;
		if (show) {
			this.toolbarEl.classList.remove('iee-is-hidden');
		} else {
			this.toolbarEl.classList.add('iee-is-hidden');
			this.closePanel();
		}
	}

	private closePanel(): void {
		if (this.panelEl) {
			this.panelEl.remove();
			this.panelEl = null;
		}
		this.editBtn.textContent = 'Edit in place';
	}

	override onunload(): void {
		this.disposed = true;
		activeOverlays.delete(this);
		this.closePanel();
		this.toolbarEl.remove();
	}

	private async mountInlinePanel(): Promise<void> {
		this.isLoadingPanel = true;
		let sourceText = '';
		try {
			sourceText = await this.app.vault.read(this.targetFile);
		} catch {
			this.isLoadingPanel = false;
			if (this.disposed) return;
			this.editBtn.textContent = 'Edit in place';
			new Notice(`Could not read ${this.targetFile.path}.`);
			return;
		}
		this.isLoadingPanel = false;
		if (this.disposed) return;

		const slice = extractEmbedSlice(sourceText, this.parsed);
		if (!slice.ok) {
			this.editBtn.textContent = 'Edit in place';
			new Notice(slice.error);
			return;
		}

		const doc = this.containerEl.ownerDocument;
		const panel = doc.createElement('div');
		panel.classList.add('iee-inline-panel');
		panel.dataset.target = this.targetFile.path;
		panel.addEventListener('click', (e) => e.stopPropagation());
		panel.addEventListener('keydown', (e) => {
			if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
				e.preventDefault();
				e.stopPropagation();
				void runSave(false);
				return;
			}
			e.stopPropagation();
		});

		let originalSlice = slice.rawSlice;
		let editedText = slice.editableText;
		let showDiff = false;
		let isSaving = false;

		const conflictBanner = panel.createDiv({ cls: 'iee-conflict-banner iee-is-hidden' });
		const textarea = panel.createEl('textarea', {
			cls: 'iee-textarea',
			attr: {
				rows: '8',
				'aria-label': `Edit ${this.targetFile.path}${this.parsed.subpath}`,
			},
		});
		textarea.value = editedText;

		const statusEl = panel.createDiv({ cls: 'iee-status-line' });
		const diffWrap = panel.createDiv({ cls: 'iee-diff-wrap' });

		const refreshPreview = () => {
			const preview = previewEmbedEdit(originalSlice, editedText, this.parsed, {
				preserveBoundaries: this.host.getPreserveBoundaries(),
				diffContextLines: this.host.getDiffContextLines(),
			});
			statusEl.setText(preview.boundaryWarnings.join(' '));
			diffWrap.empty();
			if (!showDiff) return;
			if (!this.host.isProActive()) {
				renderProUpgradeCard(
					diffWrap,
					'diff',
					'Pre-save diff preview is a Pro feature',
					'Preview line-by-line changes and boundary guards before writing back to the source note.',
					() => this.host.openWhatPro(),
				);
				return;
			}
			renderDiffGrid(diffWrap, preview.diffRows);
		};

		textarea.addEventListener('input', () => {
			editedText = textarea.value;
			refreshPreview();
		});

		const footer = panel.createDiv({ cls: 'iee-modal-footer' });
		const left = footer.createDiv({ cls: 'iee-footer-left' });
		const diffBtn = left.createEl('button', {
			text: this.host.isProActive() ? 'Preview diff' : 'Preview diff (Pro)',
			cls: 'iee-btn-secondary',
			attr: { type: 'button', 'data-action': 'toggle-diff' },
		});
		diffBtn.addEventListener('click', () => {
			showDiff = !showDiff;
			if (this.host.isProActive()) {
				diffBtn.setText(showDiff ? 'Hide diff preview' : 'Preview diff');
			}
			refreshPreview();
		});

		const right = footer.createDiv({ cls: 'iee-footer-right' });
		const cancelBtn = right.createEl('button', {
			text: 'Cancel',
			cls: 'iee-btn-secondary',
			attr: { type: 'button', 'data-action': 'cancel' },
		});
		cancelBtn.addEventListener('click', () => {
			this.closePanel();
		});

		const saveBtn = right.createEl('button', {
			text: 'Save to source',
			cls: 'mod-cta iee-btn-primary',
			attr: { type: 'button', 'data-action': 'save' },
		});

		const runSave = async (forceOverwrite: boolean) => {
			if (isSaving || this.disposed) return;
			isSaving = true;
			let beforeFull = '';
			let afterFull = '';
			let outcome: ReturnType<typeof applyEmbedEdit> | null = null;

			try {
				await this.app.vault.process(this.targetFile, (currentData) => {
					beforeFull = currentData;
					const applied = applyEmbedEdit(currentData, originalSlice, editedText, this.parsed, {
						forceOverwrite,
						preserveBoundaries: this.host.getPreserveBoundaries(),
					});
					outcome = applied;
					if (!applied.ok) return currentData;
					afterFull = applied.nextSource;
					return applied.nextSource;
				});
			} catch {
				isSaving = false;
				new Notice(`Could not save changes to ${this.targetFile.path}.`);
				return;
			}
			isSaving = false;
			if (this.disposed) return;

			const finalOutcome = outcome as ReturnType<typeof applyEmbedEdit> | null;
			if (!finalOutcome) return;

			if (!finalOutcome.ok) {
				conflictBanner.empty();
				conflictBanner.removeClass('iee-is-hidden');
				conflictBanner.createDiv({ cls: 'iee-conflict-text', text: finalOutcome.error });
				const actions = conflictBanner.createDiv({ cls: 'iee-conflict-actions' });
				const reloadBtn = actions.createEl('button', {
					text: 'Reload latest source',
					cls: 'iee-btn-secondary',
					attr: { type: 'button', 'data-action': 'reload-source' },
				});
				reloadBtn.addEventListener('click', () => {
					void (async () => {
						try {
							const fresh = await this.app.vault.read(this.targetFile);
							const freshSlice = extractEmbedSlice(fresh, this.parsed);
							if (freshSlice.ok) {
								originalSlice = freshSlice.rawSlice;
								editedText = freshSlice.editableText;
								textarea.value = editedText;
								conflictBanner.addClass('iee-is-hidden');
								refreshPreview();
							} else {
								new Notice(freshSlice.error);
							}
						} catch {
							new Notice(`Could not reload ${this.targetFile.path}.`);
						}
					})();
				});
				const forceBtn = actions.createEl('button', {
					text: 'Force overwrite',
					cls: 'mod-warning iee-btn-warning',
					attr: { type: 'button', 'data-action': 'force-save' },
				});
				forceBtn.addEventListener('click', () => {
					void runSave(true);
				});
				new Notice(finalOutcome.error);
				return;
			}

			if (finalOutcome.changed) {
				this.host.recordUndo({
					label: `Edit ${this.targetFile.basename}${this.parsed.subpath}`,
					timestamp: Date.now(),
					files: [{ path: this.targetFile.path, beforeContent: beforeFull, afterContent: afterFull }],
				});
			}

			const warnSuffix =
				finalOutcome.boundaryWarnings.length > 0 ? ` ${finalOutcome.boundaryWarnings[0]}` : '';
			new Notice(
				finalOutcome.changed
					? `Saved changes to ${this.targetFile.path}.${warnSuffix}`
					: `No changes to save in ${this.targetFile.path}.`,
			);
			this.closePanel();
		};

		saveBtn.addEventListener('click', () => {
			void runSave(false);
		});

		this.panelEl = panel;
		if (this.toolbarEl.parentElement === this.containerEl) {
			this.toolbarEl.insertAdjacentElement('afterend', panel);
		} else {
			this.containerEl.prepend(panel);
		}
		refreshPreview();
		textarea.focus();
	}
}

const activeOverlays = new Set<ReadingEmbedOverlayChild>();

export function syncReadingEmbedOverlays(showButtons: boolean): void {
	for (const overlay of Array.from(activeOverlays)) {
		overlay.syncVisibility(showButtons);
	}
}

export function cleanupReadingEmbedOverlays(): void {
	for (const overlay of Array.from(activeOverlays)) {
		overlay.unload();
	}
	activeOverlays.clear();
}

function parseEmbedAttr(src: string): ParsedEmbed | null {
	const trimmed = src.trim();
	if (!trimmed) return null;
	let decoded = trimmed;
	try {
		decoded = decodeURIComponent(trimmed);
	} catch {
		decoded = trimmed;
	}
	const parsed = parseMarkdownEmbeds(`![[${decoded}]]`);
	return parsed[0] ?? null;
}

export function attachReadingEmbedOverlays(
	app: App,
	rootEl: HTMLElement,
	ctx: MarkdownPostProcessorContext,
	host: ReadingOverlayHost,
): void {
	const embeds = rootEl.querySelectorAll('.internal-embed.markdown-embed');
	for (let i = 0; i < embeds.length; i++) {
		const embedEl = embeds[i];
		if (!embedEl || !embedEl.instanceOf(HTMLElement)) continue;
		if (embedEl.querySelector(':scope > .iee-embed-toolbar')) continue;

		const srcAttr = embedEl.getAttribute('src') ?? '';
		const parsed = parseEmbedAttr(srcAttr);
		if (!parsed) continue;

		const targetFile = app.metadataCache.getFirstLinkpathDest(parsed.target, ctx.sourcePath);
		if (!targetFile || !(targetFile instanceof TFile) || targetFile.extension !== 'md') {
			continue;
		}

		const child = new ReadingEmbedOverlayChild(embedEl, app, targetFile, parsed, host);
		ctx.addChild(child);
	}
}
