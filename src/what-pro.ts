import type { App } from 'obsidian';
import type { SponsorsManager } from './license/index';
import { demoText, showWhatProAdds, type WhatProDemoFeature, type WhatProModal } from './license/github-obsidian';
import { buildLineDiff, parseMarkdownEmbeds, planExtractSelection } from './engine';
import { PRO_FEATURES } from './pro-features';
import { PRO_UI, SPONSORS, proUpgradeUrl } from './pro';

export const SAMPLE_MASTER_NOTE = [
	'# Quarterly release brief',
	'',
	'![[Architecture#Overview]]',
	'![[Milestones#^ship-date]]',
	'![[Risk Log]]',
].join('\n');

const DEMOS: Record<string, (el: HTMLElement) => void> = {
	'batch-outline': (el) => {
		const embeds = parseMarkdownEmbeds(SAMPLE_MASTER_NOTE);
		const lines = embeds.map((e, i) => `${i + 1}. [${e.kind}] ${e.target}${e.subpath}`);
		demoText(el, 'Sequential embeds opened in one batch outline view:', lines.join('\n'));
	},
	'diff-and-boundaries': (el) => {
		const rows = buildLineDiff(
			'Target ship date: 2026-11-28 ^ship-date',
			'Target ship date: 2026-12-02 (QA signed off) ^ship-date',
			1,
		);
		const summary = rows
			.map((r) => `- ${r.leftText}\n+ ${r.rightText}`)
			.join('\n');
		demoText(el, 'Pre-save diff with ^ship-date boundary preserved:', summary);
	},
	'multi-file-undo': (el) => {
		demoText(
			el,
			'Single undo entry across 3 source files:',
			'Architecture.md (restored)\nMilestones.md (restored)\nRisk Log.md (restored)',
		);
	},
	'extract-to-embed': (el) => {
		const sample = '# Draft\n\nReusable launch checklist item one.\n';
		const from = sample.indexOf('Reusable');
		const to = sample.length - 1;
		const plan = planExtractSelection(sample, from, to, 'Launch Checklist');
		if (plan.ok) {
			demoText(
				el,
				'Selection extracted to Launch Checklist.md:',
				`Replaced with: ${plan.embedSyntax}`,
			);
		}
	},
};

export function whatProFeatures(): WhatProDemoFeature[] {
	return PRO_FEATURES.map((f) => ({
		...f,
		demo: (el: HTMLElement) => {
			const render = DEMOS[f.id];
			if (render) {
				render(el);
			} else {
				el.createEl('p', { text: f.line });
			}
			const link = el.createEl('a', {
				text: 'Compare free and Pro',
				href: proUpgradeUrl('what-pro'),
				cls: 'iee-upgrade-inline-link',
			});
			link.setAttr('target', '_blank');
			link.setAttr('rel', 'noopener noreferrer');
		},
	}));
}

export function openWhatPro(
	app: App,
	pro: SponsorsManager | null,
	pluginId: string,
	pluginName: string,
): WhatProModal {
	return showWhatProAdds(
		app,
		pro,
		{
			pluginId,
			pluginName,
			features: whatProFeatures(),
			priceText: PRO_UI.priceText,
		},
		SPONSORS,
	);
}
