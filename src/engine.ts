import type {
	ApplyEditOptions,
	ApplyEditResult,
	DiffRow,
	EmbedKind,
	EmbedSliceResult,
	EmbedUndoEntry,
	ExtractSelectionOptions,
	ExtractSelectionResult,
	ParsedEmbed,
	UndoExecutionResult,
	UndoFileOutcome,
} from './types';

const NON_MARKDOWN_EXTENSIONS = new Set([
	'png',
	'jpg',
	'jpeg',
	'gif',
	'webp',
	'svg',
	'bmp',
	'avif',
	'ico',
	'tiff',
	'tif',
	'pdf',
	'mp3',
	'wav',
	'ogg',
	'm4a',
	'flac',
	'aac',
	'mp4',
	'webm',
	'mov',
	'mkv',
	'avi',
	'ogv',
	'canvas',
	'base',
	'zip',
	'gz',
	'tar',
	'csv',
	'json',
	'xml',
	'html',
	'css',
	'js',
	'ts',
]);

interface LineInfo {
	index: number;
	text: string;
	start: number;
	end: number;
	eol: string;
}

export function detectEol(text: string): '\n' | '\r\n' {
	const crlf = text.indexOf('\r\n');
	if (crlf === -1) return '\n';
	const lf = text.indexOf('\n');
	return crlf + 1 === lf ? '\r\n' : '\n';
}

export function normalizeLineEndings(text: string, eol: '\n' | '\r\n'): string {
	const lf = text.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
	return eol === '\r\n' ? lf.replace(/\n/g, '\r\n') : lf;
}

function splitLinesWithOffsets(text: string): LineInfo[] {
	const lines: LineInfo[] = [];
	let pos = 0;
	let index = 0;
	while (pos <= text.length) {
		const nextLf = text.indexOf('\n', pos);
		if (nextLf === -1) {
			const rawLine = text.slice(pos);
			lines.push({
				index,
				text: rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine,
				start: pos,
				end: text.length,
				eol: '',
			});
			break;
		}
		const hasCr = nextLf > pos && text.charCodeAt(nextLf - 1) === 13;
		const lineEnd = hasCr ? nextLf - 1 : nextLf;
		lines.push({
			index,
			text: text.slice(pos, lineEnd),
			start: pos,
			end: lineEnd,
			eol: hasCr ? '\r\n' : '\n',
		});
		pos = nextLf + 1;
		index += 1;
	}
	return lines;
}

function computeSkippedLineSet(lines: LineInfo[]): Set<number> {
	const skipped = new Set<number>();
	let i = 0;

	// Skip YAML frontmatter at start of document (with optional UTF-8 BOM)
	if (lines.length > 0) {
		const firstClean = lines[0]!.text.replace(/^\ufeff/, '');
		if (/^---\s*$/.test(firstClean)) {
			for (let j = 1; j < lines.length; j++) {
				if (/^(?:---|\.\.\.)\s*$/.test(lines[j]!.text)) {
					for (let k = 0; k <= j; k++) skipped.add(k);
					i = j + 1;
					break;
				}
			}
		}
	}

	// Skip fenced code blocks (``` or ~~~)
	let fenceChar = '';
	let fenceLen = 0;
	for (; i < lines.length; i++) {
		const lineText = lines[i]!.text;
		if (!fenceChar) {
			const openMatch = /^\s{0,3}(`{3,}|~{3,})/.exec(lineText);
			if (openMatch) {
				fenceChar = openMatch[1]![0]!;
				fenceLen = openMatch[1]!.length;
				skipped.add(i);
			}
		} else {
			skipped.add(i);
			const closeRe = new RegExp(`^\\s{0,3}${fenceChar}{${fenceLen},}\\s*$`);
			if (closeRe.test(lineText)) {
				fenceChar = '';
				fenceLen = 0;
			}
		}
	}
	return skipped;
}

function isMarkdownTarget(target: string): boolean {
	const trimmed = target.trim();
	if (!trimmed) return false;
	if (/^(?:https?|mailto|obsidian|file):/i.test(trimmed)) return false;
	const lower = trimmed.toLowerCase();
	if (lower.endsWith('.excalidraw.md')) return false;
	const lastSlash = lower.lastIndexOf('/');
	const basename = lastSlash >= 0 ? lower.slice(lastSlash + 1) : lower;
	const dot = basename.lastIndexOf('.');
	if (dot <= 0) return true; // No extension -> Markdown note
	const ext = basename.slice(dot + 1);
	if (ext === 'md' || ext === 'markdown') return true;
	return !NON_MARKDOWN_EXTENSIONS.has(ext);
}

function parseSubpath(subpathRaw: string): {
	kind: EmbedKind;
	subpath: string;
	headingPath: string[];
	blockId: string | null;
} {
	const clean = subpathRaw.trim();
	if (!clean) {
		return { kind: 'note', subpath: '', headingPath: [], blockId: null };
	}
	if (clean.startsWith('^')) {
		const blockId = clean.slice(1).trim();
		if (blockId) {
			return { kind: 'block', subpath: `#^${blockId}`, headingPath: [], blockId };
		}
		return { kind: 'note', subpath: '', headingPath: [], blockId: null };
	}
	const parts = clean
		.split('#')
		.map((p) => p.trim())
		.filter((p) => p.length > 0);
	if (parts.length === 0) {
		return { kind: 'note', subpath: '', headingPath: [], blockId: null };
	}
	const last = parts[parts.length - 1]!;
	if (last.startsWith('^') && last.length > 1) {
		const blockId = last.slice(1).trim();
		return { kind: 'block', subpath: `#^${blockId}`, headingPath: [], blockId };
	}
	return {
		kind: 'heading',
		subpath: `#${parts.join('#')}`,
		headingPath: parts,
		blockId: null,
	};
}

function findInlineCodeSpans(line: string): Array<[number, number]> {
	const spans: Array<[number, number]> = [];
	let pos = 0;
	while (pos < line.length) {
		if (line.charCodeAt(pos) === 96) {
			let len = 1;
			while (pos + len < line.length && line.charCodeAt(pos + len) === 96) len += 1;
			const fence = '`'.repeat(len);
			let close = line.indexOf(fence, pos + len);
			while (close !== -1) {
				const afterClose = close + len;
				if (
					(close === 0 || line.charCodeAt(close - 1) !== 96) &&
					(afterClose >= line.length || line.charCodeAt(afterClose) !== 96)
				) {
					spans.push([pos, afterClose]);
					pos = afterClose;
					break;
				}
				close = line.indexOf(fence, close + 1);
			}
			if (close === -1) {
				pos += len;
			}
		} else {
			pos += 1;
		}
	}
	return spans;
}

function insideSpans(pos: number, spans: Array<[number, number]>): boolean {
	for (const [start, end] of spans) {
		if (pos >= start && pos < end) return true;
	}
	return false;
}

/**
 * Parses all Markdown note embeds (`![[Note]]`, `![[Note#Heading]]`, `![[Note#^block-id]]`,
 * and standard `![Alias](Note.md#Heading)`) while skipping frontmatter, fenced code blocks,
 * inline code spans, and non-Markdown attachments.
 */
export function parseMarkdownEmbeds(text: string): ParsedEmbed[] {
	const lines = splitLinesWithOffsets(text);
	const skipped = computeSkippedLineSet(lines);
	const embeds: ParsedEmbed[] = [];

	const tokenRe = /!\[\[([^\r\n\]]+)\]\]|!\[([^\]\r\n]*)\]\(([^)\r\n]+)\)/g;

	for (const line of lines) {
		if (skipped.has(line.index)) continue;
		const codeSpans = findInlineCodeSpans(line.text);
		tokenRe.lastIndex = 0;
		let match: RegExpExecArray | null;
		while ((match = tokenRe.exec(line.text)) !== null) {
			if (insideSpans(match.index, codeSpans)) continue;
			const raw = match[0];
			const from = line.start + match.index;
			const to = from + raw.length;

			if (match[1] !== undefined) {
				// Wikilink embed: ![[target#subpath|alias]]
				const inner = match[1];
				const pipeIdx = inner.indexOf('|');
				const linkPart = (pipeIdx >= 0 ? inner.slice(0, pipeIdx) : inner).trim();
				const alias = pipeIdx >= 0 ? inner.slice(pipeIdx + 1).trim() || null : null;
				if (!linkPart) continue;

				const hashIdx = linkPart.indexOf('#');
				const target = (hashIdx >= 0 ? linkPart.slice(0, hashIdx) : linkPart).trim();
				const subpathRaw = hashIdx >= 0 ? linkPart.slice(hashIdx + 1) : '';
				if (!target) continue; // Same-file ![[#Heading]] without target is skipped unless resolved explicitly
				if (!isMarkdownTarget(target)) continue;

				const sub = parseSubpath(subpathRaw);
				embeds.push({
					raw,
					target,
					subpath: sub.subpath,
					headingPath: sub.headingPath,
					blockId: sub.blockId,
					alias,
					kind: sub.kind,
					from,
					to,
					line: line.index,
				});
			} else if (match[3] !== undefined) {
				// Standard Markdown embed: ![alias](target.md#subpath)
				const alias = match[2]?.trim() || null;
				let dest = match[3].trim();
				if (dest.startsWith('<') && dest.endsWith('>')) {
					dest = dest.slice(1, -1).trim();
				}
				const hashIdx = dest.indexOf('#');
				const rawTarget = (hashIdx >= 0 ? dest.slice(0, hashIdx) : dest).trim();
				const subpathRaw = hashIdx >= 0 ? dest.slice(hashIdx + 1) : '';
				let decodedTarget = rawTarget;
				try {
					decodedTarget = decodeURIComponent(rawTarget);
				} catch {
					decodedTarget = rawTarget;
				}
				if (!decodedTarget.toLowerCase().endsWith('.md')) continue;
				if (!isMarkdownTarget(decodedTarget)) continue;

				let decodedSubpath = subpathRaw;
				try {
					decodedSubpath = decodeURIComponent(subpathRaw);
				} catch {
					decodedSubpath = subpathRaw;
				}
				const sub = parseSubpath(decodedSubpath);
				embeds.push({
					raw,
					target: decodedTarget,
					subpath: sub.subpath,
					headingPath: sub.headingPath,
					blockId: sub.blockId,
					alias,
					kind: sub.kind,
					from,
					to,
					line: line.index,
				});
			}
		}
	}

	return embeds;
}

/** Finds the embed containing the given character offset, or on the same line if nearby. */
export function findEmbedAtOffset(text: string, offset: number): ParsedEmbed | null {
	const embeds = parseMarkdownEmbeds(text);
	if (embeds.length === 0) return null;
	const exact = embeds.find((e) => offset >= e.from && offset <= e.to);
	if (exact) return exact;
	const lines = splitLinesWithOffsets(text);
	const currentLine = lines.find((l) =>
		l.eol.length > 0
			? offset >= l.start && offset < l.end + l.eol.length
			: offset >= l.start && offset <= l.end,
	);
	if (!currentLine) return null;
	return embeds.find((e) => e.line === currentLine.index) ?? null;
}

/** Finds the first embed on a 0-based line number. */
export function findEmbedOnLine(text: string, line: number): ParsedEmbed | null {
	const embeds = parseMarkdownEmbeds(text);
	return embeds.find((e) => e.line === line) ?? null;
}

function normalizeHeadingTitle(raw: string): string {
	return raw
		.replace(/\s+#+\s*$/, '')
		.replace(/\s+/g, ' ')
		.trim()
		.toLowerCase();
}

function parseAtxHeading(lineText: string): { level: number; title: string; normalized: string } | null {
	const m = /^\s{0,3}(#{1,6})\s+(.+?)\s*$/.exec(lineText);
	if (!m) return null;
	const title = m[2]!.replace(/\s+#+\s*$/, '').trim();
	return {
		level: m[1]!.length,
		title,
		normalized: normalizeHeadingTitle(title),
	};
}

function escapeRegExp(value: string): string {
	return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function isListLine(lineText: string): boolean {
	return /^\s*(?:[-*+]|\d+[.)])\s+/.test(lineText);
}

function lineIndent(lineText: string): number {
	let count = 0;
	for (let i = 0; i < lineText.length; i++) {
		const ch = lineText.charCodeAt(i);
		if (ch === 32) count += 1;
		else if (ch === 9) count += 4;
		else break;
	}
	return count;
}

function isBlankLine(lineText: string): boolean {
	return /^\s*$/.test(lineText);
}

function isTableLine(lineText: string): boolean {
	return /^\s*\|/.test(lineText) || /\|\s*$/.test(lineText);
}

function isBlockquoteLine(lineText: string): boolean {
	return /^\s*>/.test(lineText);
}

/**
 * Extracts the exact slice from a source note for a full-note, heading, or block embed.
 */
export function extractEmbedSlice(
	sourceContent: string,
	embed: Pick<ParsedEmbed, 'kind' | 'headingPath' | 'blockId'>,
): EmbedSliceResult {
	const eol = detectEol(sourceContent);

	if (embed.kind === 'note') {
		return {
			ok: true,
			kind: 'note',
			startOffset: 0,
			endOffset: sourceContent.length,
			rawSlice: sourceContent,
			editableText: sourceContent,
			eol,
		};
	}

	const lines = splitLinesWithOffsets(sourceContent);
	const skipped = computeSkippedLineSet(lines);

	if (embed.kind === 'heading') {
		const path = embed.headingPath.map(normalizeHeadingTitle).filter((p) => p.length > 0);
		if (path.length === 0) {
			return { ok: false, reason: 'heading-not-found', error: 'Heading path is empty.' };
		}

		let searchStart = 0;
		let searchEnd = lines.length;
		let matchedStartLine = -1;
		let matchedEndLine = lines.length;
		let matchedLevel = 1;
		let matchedTitle = '';

		for (const segment of path) {
			let foundLine = -1;
			let foundLevel = 1;
			let foundTitle = '';
			for (let i = searchStart; i < searchEnd; i++) {
				if (skipped.has(i)) continue;
				const parsed = parseAtxHeading(lines[i]!.text);
				if (parsed && parsed.normalized === segment) {
					foundLine = i;
					foundLevel = parsed.level;
					foundTitle = parsed.title;
					break;
				}
			}
			if (foundLine === -1) {
				return {
					ok: false,
					reason: 'heading-not-found',
					error: `Heading "${embed.headingPath.join('#')}" was not found in source note.`,
				};
			}

			let endLine = searchEnd;
			for (let j = foundLine + 1; j < searchEnd; j++) {
				if (skipped.has(j)) continue;
				const nextHeading = parseAtxHeading(lines[j]!.text);
				if (nextHeading && nextHeading.level <= foundLevel) {
					endLine = j;
					break;
				}
			}

			matchedStartLine = foundLine;
			matchedEndLine = endLine;
			matchedLevel = foundLevel;
			matchedTitle = foundTitle;
			searchStart = foundLine + 1;
			searchEnd = endLine;
		}

		// Trim trailing blank lines only if there is a following heading, keeping them outside the slice
		let sliceEndLine = matchedEndLine;
		if (matchedEndLine < lines.length) {
			while (sliceEndLine > matchedStartLine + 1 && isBlankLine(lines[sliceEndLine - 1]!.text)) {
				sliceEndLine -= 1;
			}
		}

		const startOffset = lines[matchedStartLine]!.start;
		const lastLine = lines[sliceEndLine - 1]!;
		const endOffset = sliceEndLine < lines.length ? lastLine.end : sourceContent.length;
		const rawSlice = sourceContent.slice(startOffset, endOffset);

		return {
			ok: true,
			kind: 'heading',
			startOffset,
			endOffset,
			rawSlice,
			editableText: rawSlice,
			eol,
			headingLevel: matchedLevel,
			headingTitle: matchedTitle,
		};
	}

	// Block embed: ^block-id
	const blockId = embed.blockId?.trim() ?? '';
	if (!blockId) {
		return { ok: false, reason: 'block-not-found', error: 'Block ID is empty.' };
	}

	const blockRe = new RegExp(`(?:^|\\s)\\^${escapeRegExp(blockId)}\\s*$`);
	let blockLineIdx = -1;
	for (let i = 0; i < lines.length; i++) {
		if (skipped.has(i)) continue;
		if (blockRe.test(lines[i]!.text)) {
			blockLineIdx = i;
			break;
		}
	}

	if (blockLineIdx === -1) {
		return {
			ok: false,
			reason: 'block-not-found',
			error: `Block "^${blockId}" was not found in source note.`,
		};
	}

	const targetLineText = lines[blockLineIdx]!.text;
	const ownLineRe = new RegExp(`^\\s*\\^${escapeRegExp(blockId)}\\s*$`);
	const blockIdOnOwnLine = ownLineRe.test(targetLineText);

	let startLine = blockLineIdx;
	let endLine = blockLineIdx;

	if (blockIdOnOwnLine && blockLineIdx > 0) {
		// Find the block immediately preceding the standalone ^block-id line
		let prev = blockLineIdx - 1;
		while (prev >= 0 && isBlankLine(lines[prev]!.text)) {
			prev -= 1;
		}
		if (prev >= 0) {
			if (skipped.has(prev)) {
				// Preceding fenced code block
				let fenceStart = prev;
				while (fenceStart > 0 && skipped.has(fenceStart - 1)) {
					fenceStart -= 1;
				}
				startLine = fenceStart;
			} else if (isTableLine(lines[prev]!.text)) {
				let cur = prev;
				while (cur > 0 && !skipped.has(cur - 1) && isTableLine(lines[cur - 1]!.text)) {
					cur -= 1;
				}
				startLine = cur;
			} else if (isBlockquoteLine(lines[prev]!.text)) {
				let cur = prev;
				while (cur > 0 && !skipped.has(cur - 1) && isBlockquoteLine(lines[cur - 1]!.text)) {
					cur -= 1;
				}
				startLine = cur;
			} else {
				let cur = prev;
				while (
					cur > 0 &&
					!skipped.has(cur - 1) &&
					!isBlankLine(lines[cur - 1]!.text) &&
					!parseAtxHeading(lines[cur - 1]!.text)
				) {
					cur -= 1;
				}
				startLine = cur;
			}
		}
	} else if (isListLine(targetLineText)) {
		// List item with optional indented children
		const baseIndent = lineIndent(targetLineText);
		let next = blockLineIdx + 1;
		while (next < lines.length && !isBlankLine(lines[next]!.text)) {
			if (lineIndent(lines[next]!.text) > baseIndent) {
				endLine = next;
				next += 1;
			} else {
				break;
			}
		}
	} else if (isBlockquoteLine(targetLineText)) {
		let cur = blockLineIdx;
		while (cur > 0 && !skipped.has(cur - 1) && isBlockquoteLine(lines[cur - 1]!.text)) {
			cur -= 1;
		}
		startLine = cur;
	} else if (isTableLine(targetLineText)) {
		let cur = blockLineIdx;
		while (cur > 0 && !skipped.has(cur - 1) && isTableLine(lines[cur - 1]!.text)) {
			cur -= 1;
		}
		startLine = cur;
	} else {
		// Standard paragraph block
		let cur = blockLineIdx;
		while (
			cur > 0 &&
			!skipped.has(cur - 1) &&
			!isBlankLine(lines[cur - 1]!.text) &&
			!parseAtxHeading(lines[cur - 1]!.text) &&
			!isListLine(lines[cur - 1]!.text) &&
			!isBlockquoteLine(lines[cur - 1]!.text) &&
			!isTableLine(lines[cur - 1]!.text)
		) {
			cur -= 1;
		}
		startLine = cur;
	}

	const startOffset = lines[startLine]!.start;
	const endOffset = lines[endLine]!.end;
	const rawSlice = sourceContent.slice(startOffset, endOffset);

	return {
		ok: true,
		kind: 'block',
		startOffset,
		endOffset,
		rawSlice,
		editableText: rawSlice,
		eol,
		blockId,
		blockIdOnOwnLine,
	};
}

/**
 * Applies an inline edit back to a source note with external-edit conflict detection
 * and optional heading/block boundary preservation.
 */
export function applyEmbedEdit(
	currentSource: string,
	originalSlice: string,
	editedText: string,
	embed: Pick<ParsedEmbed, 'kind' | 'headingPath' | 'blockId'>,
	options: ApplyEditOptions = {},
): ApplyEditResult {
	const preserveBoundaries = options.preserveBoundaries ?? true;
	const forceOverwrite = options.forceOverwrite ?? false;

	const currentSlice = extractEmbedSlice(currentSource, embed);
	if (!currentSlice.ok) {
		return {
			ok: false,
			status: 'missing-target',
			error: currentSlice.error,
		};
	}

	if (!forceOverwrite && currentSlice.rawSlice !== originalSlice) {
		return {
			ok: false,
			status: 'conflict',
			error: 'Source content changed externally since the editor opened.',
			currentSlice: currentSlice.rawSlice,
		};
	}

	const eol = currentSlice.eol;
	let nextSlice = normalizeLineEndings(editedText, eol);
	const boundaryWarnings: string[] = [];

	if (preserveBoundaries && currentSlice.kind === 'block' && currentSlice.blockId) {
		const blockId = currentSlice.blockId;
		const hasAnchorRe = new RegExp(`(?:^|\\s)\\^${escapeRegExp(blockId)}\\s*$`, 'm');
		if (!hasAnchorRe.test(nextSlice)) {
			const trimmedEnd = nextSlice.replace(/[ \t\r\n]+$/, '');
			if (currentSlice.blockIdOnOwnLine) {
				const hadBlankBeforeAnchor = new RegExp(
					`(?:\\r?\\n){2}\\s*\\^${escapeRegExp(blockId)}\\s*$`,
				).test(currentSlice.rawSlice);
				const sep = hadBlankBeforeAnchor ? `${eol}${eol}` : eol;
				nextSlice = `${trimmedEnd}${sep}^${blockId}`;
			} else if (isListLine(trimmedEnd.split(eol)[0] ?? '')) {
				const sliceLines = trimmedEnd.split(eol);
				sliceLines[0] = `${sliceLines[0]!.replace(/[ \t]+$/, '')} ^${blockId}`;
				nextSlice = sliceLines.join(eol);
			} else {
				nextSlice = trimmedEnd.length > 0 ? `${trimmedEnd} ^${blockId}` : `^${blockId}`;
			}
			boundaryWarnings.push(`Preserved block anchor ^${blockId} so the embed link stays valid.`);
		}
	}

	if (preserveBoundaries && currentSlice.kind === 'heading' && currentSlice.headingLevel) {
		const firstLine = nextSlice.split(eol)[0] ?? '';
		const parsedFirst = parseAtxHeading(firstLine);
		if (!parsedFirst) {
			boundaryWarnings.push(
				`Leading heading line was removed; transclusion ![[...#${currentSlice.headingTitle ?? ''}]] may no longer resolve.`,
			);
		} else if (parsedFirst.level !== currentSlice.headingLevel) {
			boundaryWarnings.push(
				`Heading level changed from H${currentSlice.headingLevel} to H${parsedFirst.level}; sibling section boundaries may shift.`,
			);
		}
		// Ensure we don't accidentally glue onto a following heading if there is content after endOffset
		if (currentSlice.endOffset < currentSource.length) {
			nextSlice = nextSlice.replace(/(?:\r?\n)+$/, '');
		}
	}

	const nextSource =
		currentSource.slice(0, currentSlice.startOffset) +
		nextSlice +
		currentSource.slice(currentSlice.endOffset);

	return {
		ok: true,
		status: 'applied',
		nextSource,
		beforeSlice: currentSlice.rawSlice,
		afterSlice: nextSlice,
		changed: nextSource !== currentSource,
		boundaryWarnings,
	};
}

/**
 * Previews an edit against the original slice using the exact same boundary-preservation
 * rules as applyEmbedEdit, returning the effective post-guard text, warnings, and diff rows.
 */
export function previewEmbedEdit(
	originalSlice: string,
	editedText: string,
	embed: Pick<ParsedEmbed, 'kind' | 'headingPath' | 'blockId'>,
	options: { preserveBoundaries?: boolean; diffContextLines?: number } = {},
): { afterSlice: string; boundaryWarnings: string[]; diffRows: DiffRow[] } {
	const leafEmbed =
		embed.kind === 'heading' && embed.headingPath.length > 1
			? {
					...embed,
					headingPath: [embed.headingPath[embed.headingPath.length - 1]!],
				}
			: embed;
	const applied = applyEmbedEdit(originalSlice, originalSlice, editedText, leafEmbed, {
		forceOverwrite: true,
		preserveBoundaries: options.preserveBoundaries ?? true,
	});
	const afterSlice = applied.ok ? applied.afterSlice : editedText;
	const boundaryWarnings = applied.ok ? applied.boundaryWarnings : [];
	const diffRows = buildLineDiff(originalSlice, afterSlice, options.diffContextLines ?? 1);
	return { afterSlice, boundaryWarnings, diffRows };
}

const MAX_LCS_CELLS = 250_000;

/**
 * Computes a line-by-line diff with configurable surrounding context lines.
 */
export function buildLineDiff(before: string, after: string, contextLines = 1): DiffRow[] {
	const left = before.replace(/\r\n/g, '\n').split('\n');
	const right = after.replace(/\r\n/g, '\n').split('\n');
	const m = left.length;
	const n = right.length;

	if (m * n > MAX_LCS_CELLS) {
		const fallback: DiffRow[] = [];
		const maxLen = Math.max(m, n);
		for (let idx = 0; idx < maxLen; idx++) {
			const l = idx < m ? left[idx]! : null;
			const r = idx < n ? right[idx]! : null;
			if (l === r) continue;
			if (l !== null && r !== null) {
				fallback.push({
					leftLineNumber: idx + 1,
					leftText: l,
					rightLineNumber: idx + 1,
					rightText: r,
					kind: 'modified',
				});
			} else if (l !== null) {
				fallback.push({
					leftLineNumber: idx + 1,
					leftText: l,
					rightLineNumber: null,
					rightText: '',
					kind: 'removed',
				});
			} else if (r !== null) {
				fallback.push({
					leftLineNumber: null,
					leftText: '',
					rightLineNumber: idx + 1,
					rightText: r,
					kind: 'added',
				});
			}
		}
		return fallback;
	}

	// LCS dynamic programming table (bounded for normal note slices)
	const dp: number[][] = Array.from({ length: m + 1 }, () => new Array<number>(n + 1).fill(0));
	for (let i = m - 1; i >= 0; i--) {
		for (let j = n - 1; j >= 0; j--) {
			if (left[i] === right[j]) {
				dp[i]![j] = dp[i + 1]![j + 1]! + 1;
			} else {
				dp[i]![j] = Math.max(dp[i + 1]![j]!, dp[i]![j + 1]!);
			}
		}
	}

	type RawOp = { kind: 'equal' | 'remove' | 'add'; leftIdx: number | null; rightIdx: number | null };
	const ops: RawOp[] = [];
	let i = 0;
	let j = 0;
	while (i < m && j < n) {
		if (left[i] === right[j]) {
			ops.push({ kind: 'equal', leftIdx: i, rightIdx: j });
			i += 1;
			j += 1;
		} else if (dp[i + 1]![j]! >= dp[i]![j + 1]!) {
			ops.push({ kind: 'remove', leftIdx: i, rightIdx: null });
			i += 1;
		} else {
			ops.push({ kind: 'add', leftIdx: null, rightIdx: j });
			j += 1;
		}
	}
	while (i < m) {
		ops.push({ kind: 'remove', leftIdx: i, rightIdx: null });
		i += 1;
	}
	while (j < n) {
		ops.push({ kind: 'add', leftIdx: null, rightIdx: j });
		j += 1;
	}

	// Pair consecutive remove+add runs into modified rows
	const allRows: DiffRow[] = [];
	let k = 0;
	while (k < ops.length) {
		if (ops[k]!.kind === 'equal') {
			const li = ops[k]!.leftIdx!;
			const ri = ops[k]!.rightIdx!;
			allRows.push({
				leftLineNumber: li + 1,
				leftText: left[li]!,
				rightLineNumber: ri + 1,
				rightText: right[ri]!,
				kind: 'context',
			});
			k += 1;
			continue;
		}

		const removed: number[] = [];
		const added: number[] = [];
		while (k < ops.length && ops[k]!.kind !== 'equal') {
			if (ops[k]!.kind === 'remove') removed.push(ops[k]!.leftIdx!);
			else added.push(ops[k]!.rightIdx!);
			k += 1;
		}

		const pairs = Math.min(removed.length, added.length);
		for (let p = 0; p < pairs; p++) {
			const li = removed[p]!;
			const ri = added[p]!;
			allRows.push({
				leftLineNumber: li + 1,
				leftText: left[li]!,
				rightLineNumber: ri + 1,
				rightText: right[ri]!,
				kind: 'modified',
			});
		}
		for (let p = pairs; p < removed.length; p++) {
			const li = removed[p]!;
			allRows.push({
				leftLineNumber: li + 1,
				leftText: left[li]!,
				rightLineNumber: null,
				rightText: '',
				kind: 'removed',
			});
		}
		for (let p = pairs; p < added.length; p++) {
			const ri = added[p]!;
			allRows.push({
				leftLineNumber: null,
				leftText: '',
				rightLineNumber: ri + 1,
				rightText: right[ri]!,
				kind: 'added',
			});
		}
	}

	const changedIndices: number[] = [];
	for (let r = 0; r < allRows.length; r++) {
		if (allRows[r]!.kind !== 'context') changedIndices.push(r);
	}
	if (changedIndices.length === 0) return [];

	const ctx = Math.max(0, Math.floor(contextLines));
	const keep = new Set<number>();
	for (const idx of changedIndices) {
		for (let d = -ctx; d <= ctx; d++) {
			const pos = idx + d;
			if (pos >= 0 && pos < allRows.length) keep.add(pos);
		}
	}

	return allRows.filter((_, idx) => keep.has(idx));
}

export function sanitizeNotePath(rawName: string): string | null {
	const trimmed = rawName.trim().replace(/\\/g, '/').replace(/^\/+/, '');
	if (!trimmed) return null;
	const segments = trimmed.split('/').filter((s) => s.length > 0);
	if (segments.length === 0) return null;
	const cleanSegments: string[] = [];
	for (const seg of segments) {
		if (seg === '.' || seg === '..') return null;
		const cleaned = seg.replace(/[:*?"<>|#^\]]/g, '').replace(/\[/g, '').trim();
		if (!cleaned) return null;
		cleanSegments.push(cleaned);
	}
	const joined = cleanSegments.join('/');
	return joined.toLowerCase().endsWith('.md') ? joined : `${joined}.md`;
}

export function suggestNoteNameFromSelection(selection: string): string {
	const firstNonEmpty =
		selection
			.split(/\r?\n/)
			.map((l) => l.replace(/^[#>*\-\s]+/, '').trim())
			.find((l) => l.length > 0) ?? 'Extracted note';
	const cleaned = firstNonEmpty.replace(/[:*?"<>|#^\]]/g, '').replace(/[[\\/]/g, '').trim();
	const clipped = cleaned.slice(0, 48).trim();
	return clipped || 'Extracted note';
}

/**
 * Plans extracting a selected text range from an active note into a new embedded note.
 */
export function planExtractSelection(
	activeNoteText: string,
	selectionFrom: number,
	selectionTo: number,
	targetNoteName: string,
	options: ExtractSelectionOptions = {},
): ExtractSelectionResult {
	const start = Math.max(0, Math.min(selectionFrom, selectionTo));
	const end = Math.min(activeNoteText.length, Math.max(selectionFrom, selectionTo));
	const selected = activeNoteText.slice(start, end);
	if (!selected.trim()) {
		return { ok: false, error: 'Select non-empty text before extracting to an embed.' };
	}

	const targetPath = sanitizeNotePath(targetNoteName);
	if (!targetPath) {
		return { ok: false, error: 'Enter a valid note name without traversal or forbidden characters.' };
	}

	const linkTarget = targetPath.slice(0, -3);
	const rawBlockId = options.blockId?.trim().replace(/^\^+/, '') ?? '';
	const cleanBlockId = rawBlockId.replace(/[^A-Za-z0-9-]/g, '');
	const eol = detectEol(activeNoteText);

	let newNoteContent = selected;
	let embedSyntax = `![[${linkTarget}]]`;
	if (cleanBlockId) {
		const trimmedEnd = selected.replace(/[ \t]+$/, '');
		newNoteContent = `${trimmedEnd} ^${cleanBlockId}`;
		embedSyntax = `![[${linkTarget}#^${cleanBlockId}]]`;
	}
	if (!newNoteContent.endsWith(eol)) {
		newNoteContent += eol;
	}

	const nextActiveNoteContent =
		activeNoteText.slice(0, start) + embedSyntax + activeNoteText.slice(end);

	return {
		ok: true,
		targetPath,
		embedSyntax,
		newNoteContent,
		nextActiveNoteContent,
	};
}

export const MAX_UNDO_ENTRIES = 20;

export class EmbedUndoStack {
	private entries: EmbedUndoEntry[] = [];

	push(entry: EmbedUndoEntry): void {
		if (entry.files.length === 0) return;
		this.entries.push(entry);
		if (this.entries.length > MAX_UNDO_ENTRIES) {
			this.entries.shift();
		}
	}

	peek(): EmbedUndoEntry | null {
		return this.entries.length > 0 ? this.entries[this.entries.length - 1]! : null;
	}

	pop(): EmbedUndoEntry | null {
		return this.entries.pop() ?? null;
	}

	size(): number {
		return this.entries.length;
	}

	clear(): void {
		this.entries = [];
	}
}

/**
 * Pure conflict-checked undo planner for restoring one or more source files.
 */
export function planUndoEntry(
	entry: EmbedUndoEntry,
	currentVaultFiles: Record<string, string>,
): { result: UndoExecutionResult; nextVaultFiles: Record<string, string> } {
	const nextVaultFiles: Record<string, string> = { ...currentVaultFiles };
	const outcomes: UndoFileOutcome[] = [];
	let restored = 0;
	let conflicts = 0;
	let missing = 0;

	for (const snap of entry.files) {
		if (!(snap.path in nextVaultFiles)) {
			missing += 1;
			outcomes.push({
				path: snap.path,
				status: 'missing',
				reason: 'File no longer exists in the vault.',
			});
			continue;
		}
		const current = nextVaultFiles[snap.path]!;
		if (current !== snap.afterContent) {
			conflicts += 1;
			outcomes.push({
				path: snap.path,
				status: 'conflict',
				reason: 'File was edited externally after the embed save.',
			});
			continue;
		}
		nextVaultFiles[snap.path] = snap.beforeContent;
		restored += 1;
		outcomes.push({
			path: snap.path,
			status: 'restored',
		});
	}

	return {
		result: {
			label: entry.label,
			restored,
			conflicts,
			missing,
			outcomes,
		},
		nextVaultFiles,
	};
}

export type GoldenCaseInput =
	| {
			action: 'parse';
			text: string;
	  }
	| {
			action: 'edit';
			source: string;
			currentSource?: string;
			embed: Pick<ParsedEmbed, 'kind' | 'headingPath' | 'blockId'>;
			editedText: string;
			options?: ApplyEditOptions;
			diffContextLines?: number;
	  }
	| {
			action: 'extract';
			activeNoteText: string;
			selectionFrom: number;
			selectionTo: number;
			targetNoteName: string;
			blockId?: string;
	  }
	| {
			action: 'undo';
			entry: EmbedUndoEntry;
			currentVaultFiles: Record<string, string>;
	  };

/** Golden vector runner for automated spec verification. */
export function runGoldenCase(input: GoldenCaseInput): unknown {
	if (input.action === 'parse') {
		return parseMarkdownEmbeds(input.text).map((e) => ({
			raw: e.raw,
			target: e.target,
			kind: e.kind,
			headingPath: e.headingPath,
			blockId: e.blockId,
			alias: e.alias,
			line: e.line,
		}));
	}

	if (input.action === 'edit') {
		const initial = extractEmbedSlice(input.source, input.embed);
		if (!initial.ok) {
			return { ok: false, reason: initial.reason, error: initial.error };
		}
		const current = input.currentSource ?? input.source;
		const applied = applyEmbedEdit(current, initial.rawSlice, input.editedText, input.embed, input.options);
		if (!applied.ok) {
			return {
				ok: false,
				status: applied.status,
				error: applied.error,
			};
		}
		return {
			ok: true,
			status: applied.status,
			changed: applied.changed,
			nextSource: applied.nextSource,
			boundaryWarnings: applied.boundaryWarnings,
			diffRows: buildLineDiff(applied.beforeSlice, applied.afterSlice, input.diffContextLines ?? 1),
		};
	}

	if (input.action === 'extract') {
		return planExtractSelection(
			input.activeNoteText,
			input.selectionFrom,
			input.selectionTo,
			input.targetNoteName,
			{ blockId: input.blockId },
		);
	}

	return planUndoEntry(input.entry, input.currentVaultFiles);
}
