import type { WhatProFeature } from './license/github-obsidian';

/** Canonical list of Pro features for the What Pro adds modal and README verification. */
export const PRO_FEATURES: WhatProFeature[] = [
	{
		id: 'batch-outline',
		line: 'Multi-embed batch outline editor for revising every embed in one document sequentially.',
		gate: { file: 'src/modals.ts', text: "'batch'" },
	},
	{
		id: 'diff-and-boundaries',
		line: 'Pre-save side-by-side diff previews with heading and block boundary guards.',
		gate: { file: 'src/modals.ts', text: "'diff'" },
	},
	{
		id: 'multi-file-undo',
		line: 'One-click atomic undo across all source files touched by the last save.',
		gate: { file: 'src/main.ts', text: 'One-click undo across source files requires Pro.' },
	},
	{
		id: 'extract-to-embed',
		line: 'Extract selection to embed to spin off reusable notes in one step.',
		gate: { file: 'src/modals.ts', text: "'extract'" },
	},
];
