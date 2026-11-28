export type EmbedKind = 'note' | 'heading' | 'block';

export type ProUpgradeSurface =
	| 'editor'
	| 'batch'
	| 'diff'
	| 'undo'
	| 'extract'
	| 'settings'
	| 'what-pro';

export interface ParsedEmbed {
	raw: string;
	target: string;
	subpath: string;
	headingPath: string[];
	blockId: string | null;
	alias: string | null;
	kind: EmbedKind;
	from: number;
	to: number;
	line: number;
}

export interface EmbedSlice {
	ok: true;
	kind: EmbedKind;
	startOffset: number;
	endOffset: number;
	rawSlice: string;
	editableText: string;
	eol: '\n' | '\r\n';
	headingLevel?: number;
	headingTitle?: string;
	blockId?: string;
	blockIdOnOwnLine?: boolean;
}

export interface EmbedSliceError {
	ok: false;
	reason: 'heading-not-found' | 'block-not-found';
	error: string;
}

export type EmbedSliceResult = EmbedSlice | EmbedSliceError;

export interface ApplyEditOptions {
	forceOverwrite?: boolean;
	preserveBoundaries?: boolean;
}

export interface ApplyEditSuccess {
	ok: true;
	status: 'applied';
	nextSource: string;
	beforeSlice: string;
	afterSlice: string;
	changed: boolean;
	boundaryWarnings: string[];
}

export interface ApplyEditConflict {
	ok: false;
	status: 'conflict' | 'missing-target';
	error: string;
	currentSlice?: string;
}

export type ApplyEditResult = ApplyEditSuccess | ApplyEditConflict;

export type DiffRowKind = 'context' | 'removed' | 'added' | 'modified';

export interface DiffRow {
	leftLineNumber: number | null;
	leftText: string;
	rightLineNumber: number | null;
	rightText: string;
	kind: DiffRowKind;
}

export interface UndoFileSnapshot {
	path: string;
	beforeContent: string;
	afterContent: string;
}

export interface EmbedUndoEntry {
	label: string;
	timestamp: number;
	files: UndoFileSnapshot[];
}

export interface UndoFileOutcome {
	path: string;
	status: 'restored' | 'conflict' | 'missing';
	reason?: string;
}

export interface UndoExecutionResult {
	label: string;
	restored: number;
	conflicts: number;
	missing: number;
	outcomes: UndoFileOutcome[];
}

export interface ExtractSelectionOptions {
	blockId?: string;
}

export interface ExtractSelectionPlan {
	ok: true;
	targetPath: string;
	embedSyntax: string;
	newNoteContent: string;
	nextActiveNoteContent: string;
}

export interface ExtractSelectionError {
	ok: false;
	error: string;
}

export type ExtractSelectionResult = ExtractSelectionPlan | ExtractSelectionError;

export interface InlineEmbedEditorSettings {
	showLivePreviewButtons: boolean;
	showReadingViewButtons: boolean;
	preserveBoundaries: boolean;
	diffContextLines: number;
	showStatusBar: boolean;
}
