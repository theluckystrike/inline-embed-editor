import { RangeSetBuilder, StateEffect, type Extension } from '@codemirror/state';
import {
	Decoration,
	type EditorView,
	ViewPlugin,
	WidgetType,
	type DecorationSet,
	type ViewUpdate,
} from '@codemirror/view';
import { editorLivePreviewField } from 'obsidian';
import { parseMarkdownEmbeds } from './engine';
import type { ParsedEmbed } from './types';

export interface LiveEmbedButtonHost {
	isEnabled(): boolean;
	onEditEmbed(embed: ParsedEmbed): void;
}

const redrawEffect = StateEffect.define<null>();
const activeViews = new Set<EditorView>();

export function refreshLiveEmbedViews(): void {
	for (const view of Array.from(activeViews)) {
		view.dispatch({ effects: redrawEffect.of(null) });
	}
}

function isLineTouchedBySelection(
	lineFrom: number,
	lineTo: number,
	ranges: ReadonlyArray<{ from: number; to: number }>,
): boolean {
	for (const range of ranges) {
		if (range.from <= lineTo && range.to >= lineFrom) return true;
	}
	return false;
}

class InlineEmbedActionWidget extends WidgetType {
	constructor(
		private readonly embed: ParsedEmbed,
		private readonly host: LiveEmbedButtonHost,
	) {
		super();
	}

	override eq(other: InlineEmbedActionWidget): boolean {
		return (
			this.embed.raw === other.embed.raw &&
			this.embed.from === other.embed.from &&
			this.embed.line === other.embed.line
		);
	}

	override toDOM(view: EditorView): HTMLElement {
		const doc = view.dom.ownerDocument;
		const pill = doc.createElement('span');
		pill.classList.add('iee-cm-pill');
		pill.dataset.embedKind = this.embed.kind;
		pill.dataset.embedTarget = this.embed.target;

		const label = doc.createElement('span');
		label.classList.add('iee-cm-pill-label');
		label.textContent = `${this.embed.target}${this.embed.subpath}`;
		pill.appendChild(label);

		const editBtn = doc.createElement('button');
		editBtn.type = 'button';
		editBtn.classList.add('iee-cm-pill-btn');
		editBtn.textContent = 'Edit in place';
		editBtn.setAttribute('aria-label', `Edit ${this.embed.target}${this.embed.subpath} in place`);
		editBtn.addEventListener('mousedown', (e) => {
			e.preventDefault();
			e.stopPropagation();
		});
		editBtn.addEventListener('click', (e) => {
			e.preventDefault();
			e.stopPropagation();
			this.host.onEditEmbed(this.embed);
		});
		pill.appendChild(editBtn);

		return pill;
	}

	override ignoreEvent(): boolean {
		return true;
	}
}

function isLivePreview(view: EditorView): boolean {
	return view.state.field(editorLivePreviewField, false) === true;
}

function buildDecorations(
	view: EditorView,
	host: LiveEmbedButtonHost,
	embeds: readonly ParsedEmbed[],
): DecorationSet {
	if (!host.isEnabled() || !isLivePreview(view) || embeds.length === 0) {
		return Decoration.none;
	}

	const { doc, selection } = view.state;
	const visible = view.visibleRanges;
	const builder = new RangeSetBuilder<Decoration>();

	for (const embed of embeds) {
		const lineNumber = embed.line + 1;
		if (lineNumber < 1 || lineNumber > doc.lines) continue;
		const line = doc.line(lineNumber);

		let inViewport = visible.length === 0;
		for (const range of visible) {
			if (line.to >= range.from && line.from <= range.to) {
				inViewport = true;
				break;
			}
		}
		if (!inViewport) continue;

		if (isLineTouchedBySelection(line.from, line.to, selection.ranges)) continue;

		const widget = new InlineEmbedActionWidget(embed, host);
		builder.add(line.to, line.to, Decoration.widget({ widget, side: 1 }));
	}

	return builder.finish();
}

export function liveEmbedButtonExtension(host: LiveEmbedButtonHost): Extension {
	return ViewPlugin.fromClass(
		class {
			decorations: DecorationSet;
			private cachedEmbeds: ParsedEmbed[] = [];
			private cacheValid = false;

			constructor(private readonly view: EditorView) {
				activeViews.add(view);
				this.decorations = this.rebuild(view, true);
			}

			private rebuild(view: EditorView, docChanged: boolean): DecorationSet {
				if (docChanged) {
					this.cacheValid = false;
				}
				if (!host.isEnabled() || !isLivePreview(view)) {
					return Decoration.none;
				}
				if (!this.cacheValid) {
					this.cachedEmbeds = parseMarkdownEmbeds(view.state.doc.toString());
					this.cacheValid = true;
				}
				return buildDecorations(view, host, this.cachedEmbeds);
			}

			update(update: ViewUpdate): void {
				const hasRedraw = update.transactions.some((tr) =>
					tr.effects.some((e) => e.is(redrawEffect)),
				);
				const modeChanged =
					(update.startState.field(editorLivePreviewField, false) === true) !==
					isLivePreview(update.view);
				if (
					update.docChanged ||
					update.viewportChanged ||
					update.selectionSet ||
					hasRedraw ||
					modeChanged
				) {
					this.decorations = this.rebuild(update.view, update.docChanged);
				}
			}

			destroy(): void {
				activeViews.delete(this.view);
			}
		},
		{ decorations: (v) => v.decorations },
	);
}
