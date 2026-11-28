import { afterEach, describe, expect, it, vi } from 'vitest';
import { App, Modal, Notice, TFile } from 'obsidian-test-mocks/obsidian';
import InlineEmbedEditorPlugin from '../src/main';
import { SPONSORS, bindPro, proUpgradeUrl, resetPro } from '../src/pro';
import {
	attachReadingEmbedOverlays,
	cleanupReadingEmbedOverlays,
	syncReadingEmbedOverlays,
} from '../src/reading-overlay';
import {
	DEFAULT_SETTINGS,
	InlineEmbedEditorSettingTab,
	normalizeSettings,
} from '../src/settings';
import manifest from '../manifest.json';
import whatsNew from '../src/whats-new.json';

const activePlugins: InlineEmbedEditorPlugin[] = [];

afterEach(() => {
	for (const p of activePlugins.splice(0)) {
		p.onunload();
	}
	resetPro();
	document.body.empty();
	vi.restoreAllMocks();
});

function createProStub(active: boolean) {
	let isProState = active;
	const listeners = new Set<() => void>();
	return {
		isPro: () => isProState,
		getState: () => ({ status: isProState ? 'pro' : 'signed-out', lastAttemptAt: 0 }),
		hasToken: () => isProState,
		isChecking: () => false,
		isConfigured: () => true,
		config: {
			...SPONSORS,
			source: 'inline-embed-editor',
		},
		onChange: (cb: () => void) => {
			listeners.add(cb);
			return () => {
				listeners.delete(cb);
			};
		},
		refresh: async () => undefined,
		refreshNow: async () => undefined,
		init: () => undefined,
		dispose: () => undefined,
		signOut: () => {
			isProState = false;
			for (const cb of [...listeners]) cb();
		},
		setPro: (next: boolean) => {
			isProState = next;
			for (const cb of [...listeners]) cb();
		},
	};
}

async function setupPlugin(files: Record<string, string> = {}, proActive = false) {
	const app = App.createConfigured__({ files });
	const plugin = new InlineEmbedEditorPlugin(app as never, manifest as never);
	activePlugins.push(plugin);

	const store: { data: unknown } = { data: null };
	plugin.loadData = vi.fn(async () => store.data);
	plugin.saveData = vi.fn(async (next: unknown) => {
		store.data = next;
	});

	await plugin.onload();
	const proStub = createProStub(proActive);
	plugin.pro = proStub as never;
	bindPro(plugin.pro);

	const notices: string[] = [];
	vi.spyOn(Notice.prototype, 'constructor__').mockImplementation((msg: DocumentFragment | string) => {
		notices.push(typeof msg === 'string' ? msg : (msg.textContent ?? ''));
	});

	const modals: Modal[] = [];
	const origModalCtor = Modal.prototype.constructor__;
	vi.spyOn(Modal.prototype, 'constructor__').mockImplementation(function (
		this: Modal,
		...args: unknown[]
	) {
		modals.push(this);
		return origModalCtor.apply(this, args as [never]);
	});

	return { app, plugin, proStub, notices, modals };
}

async function flushMicrotasks(): Promise<void> {
	for (let i = 0; i < 24; i++) {
		await Promise.resolve();
	}
}

describe('settings, metadata, and Pro URL routing', () => {
	it('loads default settings, matches manifest version, and repairs malformed values', async () => {
		const { plugin } = await setupPlugin({ 'Master.md': '# Master\n' });
		expect(plugin.settings).toEqual(DEFAULT_SETTINGS);
		expect(whatsNew.version).toBe(manifest.version);

		const repaired = normalizeSettings({
			showLivePreviewButtons: false,
			showReadingViewButtons: 'bad',
			preserveBoundaries: false,
			diffContextLines: '3',
			showStatusBar: false,
		});
		expect(repaired).toEqual({
			showLivePreviewButtons: false,
			showReadingViewButtons: true,
			preserveBoundaries: false,
			diffContextLines: 3,
			showStatusBar: false,
		});
	});

	it('generates contextual /pro/go URLs for each upgrade surface', () => {
		expect(proUpgradeUrl('batch')).toBe('https://notemods.com/pro/go?p=inline-embed-editor&s=batch');
		expect(proUpgradeUrl('diff')).toBe('https://notemods.com/pro/go?p=inline-embed-editor&s=diff');
		expect(proUpgradeUrl('settings')).toBe(
			'https://notemods.com/pro/go?p=inline-embed-editor&s=settings',
		);
	});

	it('renders settings tab definitions cleanly', async () => {
		const { app, plugin } = await setupPlugin({ 'Master.md': '# Master\n' }, false);
		const tab = new InlineEmbedEditorSettingTab(app as never, plugin);
		const defs = tab.getSettingDefinitions();
		expect(defs.length).toBeGreaterThanOrEqual(6);
		expect(tab.getControlValue('showLivePreviewButtons')).toBe(true);
		await tab.setControlValue('diffContextLines', '5');
		expect(plugin.settings.diffContextLines).toBe(5);
	});
});

describe('Free single-embed editor modal and conflict detection', () => {
	it('edits a heading section in place and writes atomically via vault.process', async () => {
		const files = {
			'Master.md': '# Master\n\n![[Architecture#Overview]]\n',
			'Architecture.md': '# Architecture\n\n## Overview\nOld overview text.\n\n## Details\nKeep details.\n',
		};
		const { app, plugin, modals } = await setupPlugin(files, false);
		const master = app.vault.getAbstractFileByPath('Master.md') as TFile;
		const arch = app.vault.getAbstractFileByPath('Architecture.md') as TFile;
		vi.spyOn(app.workspace, 'getActiveFile').mockReturnValue(master as never);
		vi.spyOn(app.metadataCache, 'getFirstLinkpathDest').mockReturnValue(arch as never);

		plugin.openEmbedPicker();
		await flushMicrotasks();

		const modal = modals[modals.length - 1];
		expect(modal).toBeDefined();
		const textarea = modal!.contentEl.querySelector<HTMLTextAreaElement>('.iee-textarea');
		expect(textarea?.value).toBe('## Overview\nOld overview text.');

		textarea!.value = '## Overview\nUpdated overview text.';
		textarea!.dispatchEvent(new Event('input'));

		// Free user toggling diff sees contextual Pro upgrade card
		const diffBtn = modal!.contentEl.querySelector<HTMLButtonElement>('button[data-action="toggle-diff"]');
		diffBtn?.click();
		const upgradeLink = modal!.contentEl.querySelector<HTMLAnchorElement>('.iee-pro-card-link');
		expect(upgradeLink?.getAttribute('href')).toBe(
			'https://notemods.com/pro/go?p=inline-embed-editor&s=diff',
		);

		const saveBtn = modal!.contentEl.querySelector<HTMLButtonElement>('button[data-action="save"]');
		saveBtn?.click();
		await flushMicrotasks();

		const updated = await app.vault.read(arch);
		expect(updated).toBe(
			'# Architecture\n\n## Overview\nUpdated overview text.\n\n## Details\nKeep details.\n',
		);
	});

	it('detects external conflict before overwriting', async () => {
		const files = {
			'Master.md': '![[Milestones#^ship]]\n',
			'Milestones.md': 'Ship date: Friday ^ship\n',
		};
		const { app, plugin, modals } = await setupPlugin(files, false);
		const master = app.vault.getAbstractFileByPath('Master.md') as TFile;
		const milestones = app.vault.getAbstractFileByPath('Milestones.md') as TFile;
		vi.spyOn(app.workspace, 'getActiveFile').mockReturnValue(master as never);
		vi.spyOn(app.metadataCache, 'getFirstLinkpathDest').mockReturnValue(milestones as never);

		plugin.openEmbedPicker();
		await flushMicrotasks();

		const modal = modals[modals.length - 1]!;
		const textarea = modal.contentEl.querySelector<HTMLTextAreaElement>('.iee-textarea')!;
		textarea.value = 'Ship date: Monday ^ship';
		textarea.dispatchEvent(new Event('input'));

		// Simulate external edit before save
		await app.vault.modify(milestones, 'Ship date: External change ^ship\n');

		modal.contentEl.querySelector<HTMLButtonElement>('button[data-action="save"]')?.click();
		await flushMicrotasks();

		// External change must NOT be overwritten
		expect(await app.vault.read(milestones)).toBe('Ship date: External change ^ship\n');
		const banner = modal.contentEl.querySelector('.iee-conflict-banner');
		expect(banner?.classList.contains('iee-is-hidden')).toBe(false);
	});

	it('shows boundary warnings and auto-preserved block anchor in Pro pre-save diff preview', async () => {
		const files = {
			'Master.md': '![[Milestones#^ship]]\n',
			'Milestones.md': 'Ship date: Friday ^ship\n',
		};
		const { app, plugin, modals } = await setupPlugin(files, true);
		const master = app.vault.getAbstractFileByPath('Master.md') as TFile;
		const milestones = app.vault.getAbstractFileByPath('Milestones.md') as TFile;
		vi.spyOn(app.workspace, 'getActiveFile').mockReturnValue(master as never);
		vi.spyOn(app.metadataCache, 'getFirstLinkpathDest').mockReturnValue(milestones as never);

		plugin.openEmbedPicker();
		await flushMicrotasks();

		const modal = modals[modals.length - 1]!;
		const textarea = modal.contentEl.querySelector<HTMLTextAreaElement>('.iee-textarea')!;
		textarea.value = 'Ship date: Tuesday';
		textarea.dispatchEvent(new Event('input'));

		const statusText = modal.contentEl.querySelector('.iee-status-line')?.textContent ?? '';
		expect(statusText).toContain('^ship');

		modal.contentEl.querySelector<HTMLButtonElement>('button[data-action="toggle-diff"]')?.click();
		const diffText = modal.contentEl.querySelector('.iee-diff-grid')?.textContent ?? '';
		expect(diffText).toContain('Ship date: Tuesday ^ship');
	});
});

describe('Reading view inline overlay', () => {
	it('mounts inline panel directly inside markdown-embed, syncs visibility, and cleans up on unload', async () => {
		const files = {
			'Master.md': '![[Snippet#^s1]]\n',
			'Snippet.md': 'First draft text ^s1\n',
		};
		const { app, plugin } = await setupPlugin(files, false);
		const snippet = app.vault.getAbstractFileByPath('Snippet.md') as TFile;
		vi.spyOn(app.metadataCache, 'getFirstLinkpathDest').mockReturnValue(snippet as never);

		const root = document.body.createDiv();
		const embedEl = root.createDiv({
			cls: ['internal-embed', 'markdown-embed'],
			attr: { src: 'Snippet#^s1' },
		});
		const addChild = vi.fn((child: { load?: () => void }) => {
			child.load?.();
		});

		attachReadingEmbedOverlays(
			app as never,
			root,
			{ sourcePath: 'Master.md', addChild } as never,
			{
				getPreserveBoundaries: () => true,
				getDiffContextLines: () => 1,
				isProActive: () => false,
				openWhatPro: () => plugin.openWhatPro(),
				recordUndo: (entry) => plugin.undoStack.push(entry),
				undoLastEdit: () => plugin.undoLastEdit(),
				undoStackSize: () => plugin.undoStack.size(),
				showReadingViewButtons: () => true,
			},
		);

		expect(addChild).toHaveBeenCalledTimes(1);
		const toolbar = embedEl.querySelector('.iee-embed-toolbar');
		expect(toolbar?.classList.contains('iee-is-hidden')).toBe(false);

		syncReadingEmbedOverlays(false);
		expect(toolbar?.classList.contains('iee-is-hidden')).toBe(true);
		syncReadingEmbedOverlays(true);
		expect(toolbar?.classList.contains('iee-is-hidden')).toBe(false);

		const editBtn = embedEl.querySelector<HTMLButtonElement>('button[data-action="inline-edit"]');
		expect(editBtn).not.toBeNull();
		editBtn!.click();
		await flushMicrotasks();

		const textarea = embedEl.querySelector<HTMLTextAreaElement>('.iee-inline-panel .iee-textarea');
		expect(textarea?.value).toBe('First draft text ^s1');
		textarea!.value = 'Second draft text';
		textarea!.dispatchEvent(new Event('input'));

		embedEl.querySelector<HTMLButtonElement>('.iee-inline-panel button[data-action="save"]')?.click();
		await flushMicrotasks();

		// Block ID preserved automatically
		expect(await app.vault.read(snippet)).toBe('Second draft text ^s1\n');

		cleanupReadingEmbedOverlays();
		expect(embedEl.querySelector('.iee-embed-toolbar')).toBeNull();
	});
});

describe('Pro batch outline editor and 1-click multi-file undo', () => {
	it('gates batch outline editor for Free users with contextual upgrade card', async () => {
		const files = {
			'Master.md': '![[A]]\n![[B]]\n',
			'A.md': 'Alpha\n',
			'B.md': 'Beta\n',
		};
		const { app, plugin, modals } = await setupPlugin(files, false);
		const master = app.vault.getAbstractFileByPath('Master.md') as TFile;
		vi.spyOn(app.workspace, 'getActiveFile').mockReturnValue(master as never);
		vi.spyOn(app.metadataCache, 'getFirstLinkpathDest').mockImplementation((link) => {
			return app.vault.getAbstractFileByPath(`${link}.md`) as never;
		});

		plugin.openBatchOutlineEditor();
		await flushMicrotasks();

		const modal = modals[modals.length - 1]!;
		const link = modal.contentEl.querySelector<HTMLAnchorElement>('.iee-pro-card-link');
		expect(link?.getAttribute('href')).toBe(
			'https://notemods.com/pro/go?p=inline-embed-editor&s=batch',
		);
	});

	it('saves multiple embeds atomically in Pro batch outline and reverts them with 1-click undo', async () => {
		const files = {
			'Master.md': '![[A]]\n![[B#^b1]]\n',
			'A.md': 'Alpha old\n',
			'B.md': 'Beta old ^b1\n',
		};
		const { app, plugin, modals } = await setupPlugin(files, true);
		const master = app.vault.getAbstractFileByPath('Master.md') as TFile;
		const fileA = app.vault.getAbstractFileByPath('A.md') as TFile;
		const fileB = app.vault.getAbstractFileByPath('B.md') as TFile;
		vi.spyOn(app.workspace, 'getActiveFile').mockReturnValue(master as never);
		vi.spyOn(app.metadataCache, 'getFirstLinkpathDest').mockImplementation((link) => {
			return app.vault.getAbstractFileByPath(`${link}.md`) as never;
		});

		plugin.openBatchOutlineEditor();
		await flushMicrotasks();

		const modal = modals[modals.length - 1]!;
		const textareas = modal.contentEl.querySelectorAll<HTMLTextAreaElement>('.iee-batch-textarea');
		expect(textareas).toHaveLength(2);

		textareas[0]!.value = 'Alpha new\n';
		textareas[0]!.dispatchEvent(new Event('input'));
		textareas[1]!.value = 'Beta new';
		textareas[1]!.dispatchEvent(new Event('input'));

		// Preview diff on second card
		modal.contentEl
			.querySelector<HTMLButtonElement>('button[data-action="batch-diff"][data-embed-index="1"]')
			?.click();
		expect(modal.contentEl.querySelector('.iee-diff-grid')).not.toBeNull();

		modal.contentEl.querySelector<HTMLButtonElement>('button[data-action="save-all"]')?.click();
		await flushMicrotasks();

		expect(await app.vault.read(fileA)).toBe('Alpha new\n');
		expect(await app.vault.read(fileB)).toBe('Beta new ^b1\n');
		expect(plugin.undoStack.size()).toBe(1);

		// Modified badge cleared and textarea synced to boundary-preserved slice
		const dirtyBadges = modal.contentEl.querySelectorAll('.iee-dirty-badge');
		expect(dirtyBadges[1]?.classList.contains('iee-is-hidden')).toBe(true);
		expect(textareas[1]!.value).toBe('Beta new ^b1');

		// Second consecutive save in the same modal succeeds without false external conflict
		textareas[1]!.value = 'Beta second revision';
		textareas[1]!.dispatchEvent(new Event('input'));
		modal.contentEl.querySelector<HTMLButtonElement>('button[data-action="save-all"]')?.click();
		await flushMicrotasks();
		expect(await app.vault.read(fileB)).toBe('Beta second revision ^b1\n');
		expect(plugin.undoStack.size()).toBe(2);

		// Undo second save then first save
		await plugin.undoLastEdit();
		expect(await app.vault.read(fileB)).toBe('Beta new ^b1\n');
		await plugin.undoLastEdit();
		expect(await app.vault.read(fileA)).toBe('Alpha old\n');
		expect(await app.vault.read(fileB)).toBe('Beta old ^b1\n');
	});
});
