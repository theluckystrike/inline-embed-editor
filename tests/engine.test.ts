import { describe, expect, it } from 'vitest';
import vectors from './vectors/inline-embed-editor.json';
import {
	EmbedUndoStack,
	applyEmbedEdit,
	buildLineDiff,
	extractEmbedSlice,
	findEmbedAtOffset,
	findEmbedOnLine,
	parseMarkdownEmbeds,
	planExtractSelection,
	previewEmbedEdit,
	runGoldenCase,
	sanitizeNotePath,
	suggestNoteNameFromSelection,
	type GoldenCaseInput,
} from '../src/engine';

describe('golden spec vectors', () => {
	for (const testCase of vectors.cases) {
		it(testCase.name, () => {
			const input = testCase.args[0] as GoldenCaseInput;
			expect(runGoldenCase(input)).toEqual(testCase.expected);
		});
	}
});

describe('embed parser and cursor lookup', () => {
	it('finds embeds by offset or line and ignores attachments', () => {
		const doc = '# Doc\n\nSee ![[Alpha#Goals]] here.\n![[photo.png]]\n';
		const embeds = parseMarkdownEmbeds(doc);
		expect(embeds).toHaveLength(1);
		expect(embeds[0]?.target).toBe('Alpha');
		expect(findEmbedAtOffset(doc, doc.indexOf('Alpha'))?.target).toBe('Alpha');
		expect(findEmbedAtOffset(doc, doc.indexOf('See'))?.target).toBe('Alpha');
		expect(findEmbedOnLine(doc, 2)?.headingPath).toEqual(['Goals']);
		expect(findEmbedOnLine(doc, 3)).toBeNull();
	});

	it('skips excalidraw and external URLs', () => {
		const doc = '![[Sketch.excalidraw.md]]\n![Ext](https://notemods.com/a.md)\n![[Real Note]]\n';
		const embeds = parseMarkdownEmbeds(doc);
		expect(embeds.map((e) => e.target)).toEqual(['Real Note']);
	});
});

describe('slice extraction and boundary guards', () => {
	it('extracts a list item block with indented children', () => {
		const src = '# Tasks\n- Parent task ^t1\n  - Child one\n  - Child two\n- Sibling task\n';
		const slice = extractEmbedSlice(src, { kind: 'block', headingPath: [], blockId: 't1' });
		expect(slice.ok).toBe(true);
		if (slice.ok) {
			expect(slice.rawSlice).toBe('- Parent task ^t1\n  - Child one\n  - Child two');
		}
	});

	it('extracts a standalone block ID placed below a fenced code block', () => {
		const src = '# Code\n\n```ts\nconst x = 1;\n```\n^snippet\n\nAfter.\n';
		const slice = extractEmbedSlice(src, { kind: 'block', headingPath: [], blockId: 'snippet' });
		expect(slice.ok).toBe(true);
		if (slice.ok) {
			expect(slice.rawSlice).toBe('```ts\nconst x = 1;\n```\n^snippet');
			expect(slice.blockIdOnOwnLine).toBe(true);
		}
	});

	it('warns when a heading level changes and allows force overwrite on conflict', () => {
		const orig = '## Scope\nOriginal.\n\n## End\nDone.\n';
		const slice = extractEmbedSlice(orig, { kind: 'heading', headingPath: ['Scope'], blockId: null });
		expect(slice.ok).toBe(true);
		if (!slice.ok) return;

		const externallyModified = '## Scope\nChanged externally.\n\n## End\nDone.\n';
		const blocked = applyEmbedEdit(
			externallyModified,
			slice.rawSlice,
			'### Scope\nForced.\n',
			{ kind: 'heading', headingPath: ['Scope'], blockId: null },
			{ forceOverwrite: false, preserveBoundaries: true },
		);
		expect(blocked.ok).toBe(false);

		const forced = applyEmbedEdit(
			externallyModified,
			slice.rawSlice,
			'### Scope\nForced.',
			{ kind: 'heading', headingPath: ['Scope'], blockId: null },
			{ forceOverwrite: true, preserveBoundaries: true },
		);
		expect(forced.ok).toBe(true);
		if (forced.ok) {
			expect(forced.boundaryWarnings).toHaveLength(1);
			expect(forced.nextSource).toContain('### Scope\nForced.\n\n## End');
		}
	});

	it('handles missing heading and missing block cleanly', () => {
		expect(
			extractEmbedSlice('# Only\nText\n', { kind: 'heading', headingPath: ['Missing'], blockId: null }).ok,
		).toBe(false);
		expect(
			extractEmbedSlice('# Only\nText\n', { kind: 'block', headingPath: [], blockId: 'missing' }).ok,
		).toBe(false);
	});

	it('preserves blank line before standalone table block ID when re-attaching anchor', () => {
		const src = '# Data\n\n| A | B |\n| --- | --- |\n| 1 | 2 |\n\n^my-table\n\nAfter.\n';
		const slice = extractEmbedSlice(src, { kind: 'block', headingPath: [], blockId: 'my-table' });
		expect(slice.ok).toBe(true);
		if (!slice.ok) return;
		const applied = applyEmbedEdit(
			src,
			slice.rawSlice,
			'| A | B |\n| --- | --- |\n| 1 | 9 |',
			{ kind: 'block', headingPath: [], blockId: 'my-table' },
			{ preserveBoundaries: true },
		);
		expect(applied.ok).toBe(true);
		if (applied.ok) {
			expect(applied.nextSource).toBe(
				'# Data\n\n| A | B |\n| --- | --- |\n| 1 | 9 |\n\n^my-table\n\nAfter.\n',
			);
			expect(applied.boundaryWarnings).toHaveLength(1);
		}
	});

	it('emits boundary warnings in previewEmbedEdit for nested heading embeds', () => {
		const preview = previewEmbedEdit(
			'### Index\nOld body.',
			'## Index\nNew body.',
			{ kind: 'heading', headingPath: ['Storage', 'Index'], blockId: null },
			{ preserveBoundaries: true, diffContextLines: 1 },
		);
		expect(preview.boundaryWarnings).toHaveLength(1);
		expect(preview.boundaryWarnings[0]).toContain('H3');
		expect(preview.diffRows.length).toBeGreaterThan(0);
	});
});

describe('diff, extract, and undo stack helpers', () => {
	it('returns empty diff when before and after are equal', () => {
		expect(buildLineDiff('same\nline', 'same\nline')).toEqual([]);
	});

	it('rejects path traversal in sanitizeNotePath and derives clean note names', () => {
		expect(sanitizeNotePath('../secret')).toBeNull();
		expect(sanitizeNotePath('   ')).toBeNull();
		expect(sanitizeNotePath('Projects/New Note')).toBe('Projects/New Note.md');
		expect(suggestNoteNameFromSelection('## Launch checklist\nDetails')).toBe('Launch checklist');
	});

	it('rejects empty selection in planExtractSelection', () => {
		const res = planExtractSelection('   ', 0, 3, 'Note');
		expect(res.ok).toBe(false);
	});

	it('caps undo stack entries and supports peek/pop/clear', () => {
		const stack = new EmbedUndoStack();
		for (let i = 0; i < 25; i++) {
			stack.push({
				label: `edit-${i}`,
				timestamp: i,
				files: [{ path: 'A.md', beforeContent: 'a', afterContent: 'b' }],
			});
		}
		expect(stack.size()).toBe(20);
		expect(stack.peek()?.label).toBe('edit-24');
		expect(stack.pop()?.label).toBe('edit-24');
		stack.clear();
		expect(stack.size()).toBe(0);
	});
});
