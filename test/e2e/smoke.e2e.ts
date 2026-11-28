import { browser, expect } from '@wdio/globals';
import { obsidianPage } from 'wdio-obsidian-service';
import { pluginId, reloadPlugin } from './load';

async function setPro(on: boolean): Promise<void> {
	await browser.executeObsidian(
		async ({ app }, id, value) => {
			interface Pro {
				opts: { http: unknown };
				refreshNow(): Promise<void>;
				signOut(): void;
			}
			const p = (app as unknown as { plugins: { plugins: Record<string, { pro: Pro }> } }).plugins
				.plugins[id]!;
			if (!value) {
				p.pro.signOut();
				return;
			}
			const reply = {
				status: 200,
				json: {
					data: {
						viewer: { login: 'demo-reader' },
						user: {
							sponsorshipForViewerAsSponsor: {
								isActive: true,
								isOneTimePayment: false,
								tier: { name: '$5 a month', monthlyPriceInCents: 500 },
							},
						},
					},
				},
			};
			p.pro.opts.http = () => Promise.resolve(reply);
			app.secretStorage.setSecret(`${id}-github-token`, `gho_${'0'.repeat(36)}`);
			await p.pro.refreshNow();
		},
		pluginId,
		on,
	);
}

async function closeModal(selector: string): Promise<void> {
	const open = await browser.$(selector).isExisting();
	if (!open) return;
	await browser.keys('Escape');
	const gone = await browser
		.$(selector)
		.waitForExist({ timeout: 3000, reverse: true })
		.catch(() => false);
	if (!gone) {
		await browser.$(`${selector} .modal-close-button`).click();
		await browser.$(selector).waitForExist({ timeout: 5000, reverse: true });
	}
}

describe(`${pluginId} end-to-end tests`, function () {
	it('is enabled and reloads with no console errors', async function () {
		const state = await reloadPlugin(pluginId);
		expect(state).toEqual({ enabled: true, reloaded: true, errors: [] });
	});

	it('edits an embedded heading section in place via command and preserves sibling sections', async function () {
		await setPro(false);
		await obsidianPage.write(
			'E2E/SourceNote.md',
			'# Source Note\n\n## Overview\nOriginal overview line.\n\n## Sibling\nSibling content stays intact.\n',
		);
		await obsidianPage.write(
			'E2E/MasterNote.md',
			'# Master Note\n\n![[E2E/SourceNote#Overview]]\n',
		);
		await obsidianPage.openFile('E2E/MasterNote.md');

		await browser.executeObsidian(async ({ app }) => {
			const leaf = app.workspace.getLeaf(false);
			const state = leaf.getViewState();
			await leaf.setViewState({
				...state,
				state: { ...(state.state ?? {}), mode: 'source', source: false },
			});
			const view = leaf.view as { editor?: { setCursor: (pos: { line: number; ch: number }) => void } };
			view.editor?.setCursor({ line: 2, ch: 4 });
		});

		await browser.executeObsidianCommand(`${pluginId}:edit-embed-at-cursor`);
		await browser.$('.modal.iee-modal').waitForExist({ timeout: 5000 });

		await browser.execute(() => {
			const textarea = document.querySelector<HTMLTextAreaElement>('.modal.iee-modal .iee-textarea');
			if (textarea) {
				textarea.value = '## Overview\nEdited in place from MasterNote.';
				textarea.dispatchEvent(new Event('input'));
			}
			document
				.querySelector<HTMLButtonElement>('.modal.iee-modal button[data-action="save"]')
				?.click();
		});

		await browser.$('.modal.iee-modal').waitForExist({ timeout: 5000, reverse: true });

		const updatedSource = await obsidianPage.read('E2E/SourceNote.md');
		expect(updatedSource).toBe(
			'# Source Note\n\n## Overview\nEdited in place from MasterNote.\n\n## Sibling\nSibling content stays intact.\n',
		);
	});

	it('runs Pro batch outline editor with diff preview, atomic save, and 1-click undo across files', async function () {
		await setPro(true);
		const origA = '# Part A\nAlpha original.\n';
		const origB = '# Part B\nBeta original. ^b1\n';
		await obsidianPage.write('E2E/BatchA.md', origA);
		await obsidianPage.write('E2E/BatchB.md', origB);
		await obsidianPage.write(
			'E2E/BatchMaster.md',
			'# Batch Master\n\n![[E2E/BatchA]]\n![[E2E/BatchB#^b1]]\n',
		);
		await obsidianPage.openFile('E2E/BatchMaster.md');

		await browser.executeObsidianCommand(`${pluginId}:batch-edit-embeds`);
		await browser.$('.modal.iee-batch-modal').waitForExist({ timeout: 5000 });

		await browser.execute(() => {
			const areas = document.querySelectorAll<HTMLTextAreaElement>(
				'.modal.iee-batch-modal .iee-batch-textarea',
			);
			if (areas[0]) {
				areas[0].value = '# Part A\nAlpha updated in batch.\n';
				areas[0].dispatchEvent(new Event('input'));
			}
			if (areas[1]) {
				areas[1].value = 'Beta updated in batch.';
				areas[1].dispatchEvent(new Event('input'));
			}
			document
				.querySelector<HTMLButtonElement>(
					'.modal.iee-batch-modal button[data-action="batch-diff"][data-embed-index="1"]',
				)
				?.click();
		});

		await browser.waitUntil(
			async () =>
				browser.execute(() =>
					Boolean(document.querySelector('.modal.iee-batch-modal .iee-diff-grid')),
				),
			{ timeout: 5000, timeoutMsg: 'expected diff preview grid to render in batch outline modal' },
		);

		await browser.execute(() => {
			document
				.querySelector<HTMLButtonElement>('.modal.iee-batch-modal button[data-action="save-all"]')
				?.click();
		});

		await browser.waitUntil(
			async () => (await obsidianPage.read('E2E/BatchA.md')).includes('Alpha updated in batch.'),
			{ timeout: 5000, timeoutMsg: 'expected BatchA.md to be updated atomically' },
		);
		expect(await obsidianPage.read('E2E/BatchB.md')).toBe(
			'# Part B\nBeta updated in batch. ^b1\n',
		);

		await closeModal('.modal.iee-batch-modal');

		await browser.executeObsidianCommand(`${pluginId}:undo-last-embed-edit`);
		await browser.waitUntil(
			async () =>
				(await obsidianPage.read('E2E/BatchA.md')) === origA &&
				(await obsidianPage.read('E2E/BatchB.md')) === origB,
			{ timeout: 5000, timeoutMsg: 'expected 1-click undo to restore both source files' },
		);

		await setPro(false);
	});

	it('opens the settings tab via app.setting.openTabById and renders controls and Pro section cleanly', async function () {
		const settingsCheck = await browser.executeObsidian(async ({ app }, id) => {
			interface SettingApi {
				open(): void;
				openTabById(tabId: string): void;
				close(): void;
			}
			const setting = (app as unknown as { setting: SettingApi }).setting;
			const errors: string[] = [];
			const originalError = console.error;
			console.error = (...args: unknown[]) => {
				errors.push(args.map(String).join(' '));
				originalError(...args);
			};
			try {
				setting.open();
				setting.openTabById(id);
				await new Promise((r) => setTimeout(r, 350));
				const content = activeDocument.querySelector<HTMLElement>(
					'.modal.mod-settings .vertical-tab-content, .vertical-tab-content',
				);
				const text = content?.textContent ?? '';
				const controls =
					content?.querySelectorAll('input, select, button, .checkbox-container').length ?? 0;
				return {
					hasContent: Boolean(content),
					hasLivePreviewSetting: text.includes('Show edit buttons in Live Preview'),
					hasReadingViewSetting: text.includes('Show edit buttons in Reading view'),
					hasBoundarySetting: text.includes('Preserve heading and block boundaries'),
					hasProSection: text.includes('Pro') && text.includes('What Pro adds'),
					controlsCount: controls,
					errors,
				};
			} finally {
				console.error = originalError;
				setting.close();
			}
		}, pluginId);

		expect(settingsCheck.hasContent).toBe(true);
		expect(settingsCheck.hasLivePreviewSetting).toBe(true);
		expect(settingsCheck.hasReadingViewSetting).toBe(true);
		expect(settingsCheck.hasBoundarySetting).toBe(true);
		expect(settingsCheck.hasProSection).toBe(true);
		expect(settingsCheck.controlsCount).toBeGreaterThanOrEqual(4);
		expect(settingsCheck.errors).toEqual([]);
	});
});
