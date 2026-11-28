/**
 * The review side panel: one card per pen mark, Implement / Skip, an editable
 * text box per card, Undo, and the inline diff preview in the note.
 */
import {
	ItemView,
	MarkdownView,
	Notice,
	TFile,
	debounce,
	setIcon,
	type Editor,
	type WorkspaceLeaf,
} from 'obsidian';
import { lineOf } from './core/anchor';
import { anchorFromSelection, planChange } from './core/apply';
import { describeStats, editRows, markStats, snippet, type EditRow } from './core/track';
import { revertRange, type WriteRecord } from './core/history';
import type { ReviewEdit, ReviewSession } from './core/types';
import { addTrailMark, clearDiffMarks, removeTrailMark, showPreview } from './cm-diff';
import { confirm } from './modals';
import type { TrackMode } from './cm-diff';
import type MarkupReviewerPlugin from './main';

export const VIEW_TYPE = 'markup-reviewer-panel';

/** How long the button row flashes green after a push. */
const PUSHED_FLASH_MS = 2500;

/** Characters of each side of an edit shown in the edit list (a one-sided edit gets both halves). */
const SNIPPET_HALF = 15;
/** Rows drawn in the edit list; the rest are summarised in one line. */
const MAX_EDIT_ROWS = 300;

const KIND_LABEL: Record<ReviewEdit['kind'], string> = {
	replace: 'Replace',
	insert: 'Insert',
	delete: 'Delete',
	comment: 'Comment',
};

const HOW_LABEL: Record<string, string> = {
	fuzzy: 'Matched ignoring spacing',
	context: 'Placed by surrounding text',
	line: 'Placed at end of line',
};

/** A comment whose text box is empty: implementing it writes nothing. */
function isBareComment(edit: ReviewEdit): boolean {
	return edit.kind === 'comment' && edit.draft === '';
}

export class MarkupReviewView extends ItemView {
	private busy: { message: string; abort: AbortController } | null = null;
	private error: string | null = null;
	private selectedId: string | null = null;
	private readonly refreshSoon = debounce(() => this.refresh(), 300, true);
	/** The tracking buttons at the top; re-rendered on their own so typing in a card isn't interrupted. */
	private barEl: HTMLElement | null = null;
	/** The list of tracked edits, below the tracking buttons. */
	private editsEl: HTMLElement | null = null;
	/** What the edit list last drew, so an unchanged list isn't rebuilt every refresh. */
	private editsKey: string | null = null;
	/** Everything below the edit list: the review itself, or the Review markup button. */
	private bodyEl: HTMLElement | null = null;
	/** True while a Start/Stop/Pause from the bar is running, so redraws keep its buttons disabled. */
	private trackRunning = false;

	constructor(
		leaf: WorkspaceLeaf,
		private readonly plugin: MarkupReviewerPlugin,
	) {
		super(leaf);
	}

	getViewType(): string {
		return VIEW_TYPE;
	}
	getDisplayText(): string {
		return 'Markup review';
	}
	getIcon(): string {
		return 'pen-line';
	}

	private get session(): ReviewSession | null {
		return this.plugin.activeSession();
	}

	async onOpen(): Promise<void> {
		this.ensureLayout();
		this.registerEvent(
			this.app.workspace.on('editor-change', (_editor, info) => {
				if (this.session && info.file?.path === this.session.notePath) this.refreshSoon();
			}),
		);
		this.render();
		await Promise.resolve();
	}

	async onClose(): Promise<void> {
		const ed = this.findEditor();
		if (ed) showPreview(ed, null, false);
		await Promise.resolve();
	}

	// ── State changes driven by the plugin ──────────────────────────────

	setBusy(message: string, abort: AbortController): void {
		this.busy = { message, abort };
		this.error = null;
		this.render();
	}

	setError(message: string): void {
		this.busy = null;
		this.error = message;
		this.render();
	}

	/** Show a session (fresh from Claude or resumed) and select its first pending edit. */
	showSession(): void {
		this.busy = null;
		this.error = null;
		const s = this.session;
		this.selectedId = s?.edits.find((e) => e.status === 'pending')?.id ?? null;
		this.render();
		void this.select(this.selectedId, true);
	}

	/** Re-render and re-preview after the note or settings changed. */
	refresh(): void {
		this.render();
		this.updatePreview(false);
	}

	// ── Editor access ───────────────────────────────────────────────────

	private findMarkdownView(): MarkdownView | null {
		const path = this.session?.notePath;
		if (!path) return null;
		for (const leaf of this.app.workspace.getLeavesOfType('markdown')) {
			const v = leaf.view;
			if (v instanceof MarkdownView && v.file?.path === path) return v;
		}
		return null;
	}

	private findEditor(): Editor | null {
		return this.findMarkdownView()?.editor ?? null;
	}

	/** The note's editor, opening the note if it isn't open. */
	private async ensureEditor(): Promise<Editor | null> {
		const open = this.findMarkdownView();
		if (open) return open.editor;
		const s = this.session;
		const file = s ? this.app.vault.getAbstractFileByPath(s.notePath) : null;
		if (!(file instanceof TFile)) {
			new Notice(`Markup Reviewer: the note ${s?.notePath ?? ''} no longer exists.`);
			return null;
		}
		const leaf = this.app.workspace.getLeaf(false);
		await leaf.openFile(file);
		return leaf.view instanceof MarkdownView ? leaf.view.editor : null;
	}

	// ── Selection and preview ───────────────────────────────────────────

	private edit(id: string | null): ReviewEdit | undefined {
		return id ? this.session?.edits.find((e) => e.id === id) : undefined;
	}

	private async select(id: string | null, scroll: boolean): Promise<void> {
		this.selectedId = id;
		this.contentEl.querySelectorAll('.markup-reviewer-card').forEach((el) => {
			el.toggleClass('is-selected', (el as HTMLElement).dataset.id === id);
		});
		if (scroll && id) {
			this.contentEl
				.querySelector(`.markup-reviewer-card[data-id="${id}"]`)
				?.scrollIntoView({ block: 'nearest' });
			await this.ensureEditor();
		}
		this.updatePreview(scroll);
	}

	private updatePreview(scroll: boolean): void {
		const editor = this.findEditor();
		if (!editor) return;
		const edit = this.edit(this.selectedId);
		if (!edit || edit.status !== 'pending') {
			showPreview(editor, null, false);
			return;
		}
		const plan = planChange(editor.getValue(), edit, edit.draft);
		if (!plan) {
			showPreview(editor, null, false);
			return;
		}
		if (isBareComment(edit)) {
			const { from, to } = plan.located;
			showPreview(editor, { from, to, inserted: '', mode: 'focus' }, scroll);
			return;
		}
		const { change } = plan;
		showPreview(editor, { from: change.from, to: change.to, inserted: change.inserted }, scroll);
	}

	// ── Actions ─────────────────────────────────────────────────────────

	private async implement(edit: ReviewEdit): Promise<void> {
		if (edit.status !== 'pending') return;
		if (isBareComment(edit)) {
			// "Resolve": the remark needed no text change (or was handled by hand).
			this.plugin.undo.push({ editId: edit.id, prevStatus: edit.status, write: null });
			edit.status = 'implemented';
			this.afterAction(edit);
			return;
		}
		const editor = await this.ensureEditor();
		if (!editor) return;
		const doc = editor.getValue();
		const plan = planChange(doc, edit, edit.draft);
		if (!plan) {
			new Notice(
				"Couldn't find this edit's text in the note. Select the text (or put the cursor where it goes) in the note, then click Use selection.",
			);
			return;
		}
		const { change } = plan;
		let write: WriteRecord | null = null;
		if (change.removed !== '' || change.inserted !== '') {
			editor.replaceRange(
				change.inserted,
				editor.offsetToPos(change.from),
				editor.offsetToPos(change.to),
			);
			write = {
				from: change.from,
				removed: change.removed,
				inserted: change.inserted,
				ctx: doc.slice(Math.max(0, change.from - 30), change.from),
			};
			// A tracked note already shows every change in its markup layer.
			if (
				this.plugin.settings.keepTrail &&
				!this.plugin.tracker.isTracked(this.session?.notePath)
			) {
				addTrailMark(editor, {
					editId: edit.id,
					from: change.from,
					inserted: change.inserted,
					removed: change.removed,
				});
			}
		}
		this.plugin.undo.push({ editId: edit.id, prevStatus: edit.status, write });
		edit.status = 'implemented';
		this.afterAction(edit);
	}

	private skip(edit: ReviewEdit): void {
		if (edit.status !== 'pending') return;
		this.plugin.undo.push({ editId: edit.id, prevStatus: edit.status, write: null });
		edit.status = 'skipped';
		this.afterAction(edit);
	}

	private restore(edit: ReviewEdit): void {
		edit.status = 'pending';
		this.plugin.saveSessionSoon();
		this.render();
		void this.select(edit.id, true);
	}

	private afterAction(edit: ReviewEdit): void {
		this.plugin.saveSessionSoon();
		let next: string | null = edit.id;
		if (this.plugin.settings.autoAdvance) next = this.nextPending(edit.id) ?? edit.id;
		this.render();
		void this.select(next, true);
	}

	private nextPending(afterId: string): string | null {
		const edits = this.session?.edits ?? [];
		const start = edits.findIndex((e) => e.id === afterId);
		for (let k = 1; k <= edits.length; k++) {
			const e = edits[(start + k) % edits.length];
			if (e.status === 'pending') return e.id;
		}
		return null;
	}

	async undoLast(): Promise<void> {
		const entry = this.plugin.undo.peek();
		if (!entry) {
			new Notice('Nothing to undo.');
			return;
		}
		if (entry.write) {
			const editor = await this.ensureEditor();
			if (!editor) return;
			const range = revertRange(editor.getValue(), entry.write);
			if (!range) {
				new Notice(
					"Can't undo: the text this edit wrote has since been changed in the note. Use the editor's own undo instead.",
				);
				return;
			}
			editor.replaceRange(
				entry.write.removed,
				editor.offsetToPos(range.from),
				editor.offsetToPos(range.to),
			);
			removeTrailMark(editor, entry.editId);
		}
		this.plugin.undo.pop();
		const edit = this.edit(entry.editId);
		if (edit) edit.status = entry.prevStatus;
		this.plugin.saveSessionSoon();
		this.render();
		void this.select(entry.editId, true);
	}

	private useSelection(edit: ReviewEdit): void {
		const mv = this.findMarkdownView();
		if (!mv) {
			new Notice('Open the note, select the text this edit applies to, then click Use selection.');
			return;
		}
		const ed = mv.editor;
		const a = ed.posToOffset(ed.getCursor('from'));
		const b = ed.posToOffset(ed.getCursor('to'));
		Object.assign(edit, anchorFromSelection(ed.getValue(), a, b));
		edit.reanchored = true;
		if (edit.kind !== 'comment') {
			edit.kind = !edit.original ? 'insert' : edit.draft ? 'replace' : 'delete';
		}
		this.plugin.saveSessionSoon();
		this.render();
		void this.select(edit.id, false);
	}

	clearMarks(): void {
		const ed = this.findEditor();
		if (ed) clearDiffMarks(ed);
		this.updatePreview(false);
	}

	private async endReview(): Promise<void> {
		const s = this.session;
		if (!s) return;
		const pending = s.edits.filter((e) => e.status === 'pending').length;
		if (pending > 0) {
			const ok = await confirm(
				this.app,
				'End markup review?',
				`${pending} edit${pending === 1 ? ' is' : 's are'} still pending. Ending the review discards them and clears the highlights. Changes already made to the note stay.`,
				'End review',
			);
			if (!ok) return;
		}
		const ed = this.findEditor();
		if (ed) clearDiffMarks(ed);
		await this.plugin.endSession();
		this.selectedId = null;
		this.render();
	}

	// ── Rendering ───────────────────────────────────────────────────────

	private ensureLayout(): { bar: HTMLElement; body: HTMLElement } {
		if (!this.barEl || !this.bodyEl || !this.contentEl.contains(this.bodyEl)) {
			this.contentEl.empty();
			this.contentEl.addClass('markup-reviewer');
			this.barEl = this.contentEl.createDiv('markup-reviewer-track');
			this.editsEl = this.contentEl.createDiv('markup-reviewer-edits');
			this.editsKey = null;
			this.bodyEl = this.contentEl.createDiv('markup-reviewer-body');
			this.renderTrackBar();
		}
		return { bar: this.barEl, body: this.bodyEl };
	}

	/**
	 * Tracking controls for the active note. Row 1: Start | Stop | Pause (Resume
	 * while paused), shaded light green while the note is tracked, light amber
	 * while paused and light red when it isn't tracked.
	 * Row 2: Orig | Mark | Final, with the current display highlighted.
	 */
	/** Until when (ms) the button row shows the green "pushed" flash. */
	private pushedUntil = 0;

	flashPushed(): void {
		this.pushedUntil = Date.now() + PUSHED_FLASH_MS;
		this.renderTrackBar();
		window.setTimeout(() => this.renderTrackBar(), PUSHED_FLASH_MS + 50);
	}

	renderTrackBar(): void {
		const bar = this.barEl;
		if (!bar) {
			this.ensureLayout();
			return;
		}
		bar.empty();
		const tracker = this.plugin.tracker;
		const active = this.app.workspace.getActiveFile();
		const activeNote = active && active.extension === 'md' ? active : null;
		// Locked onto the tracked note (even while paused) until Stop or Discard; otherwise the active note.
		const locked = tracker.lockedFile();
		const file = locked ?? activeNote;
		const tracked = !!locked;
		const paused = !!locked && tracker.isPaused(locked.path);

		const title = bar.createDiv('markup-reviewer-track-title');
		if (file) {
			const name = title.createSpan({ cls: 'markup-reviewer-track-file', text: file.basename });
			if (locked) {
				name.addClass('is-link');
				name.setAttribute('aria-label', `Open ${file.name}`);
				name.onclick = () => void this.app.workspace.openLinkText(file.path, '', false);
			}
			title.appendText(' · ');
			title.createSpan({
				cls: paused
					? 'markup-reviewer-track-state is-paused'
					: tracked
						? 'markup-reviewer-track-state is-tracking'
						: 'markup-reviewer-track-state',
				text: paused ? 'Paused' : tracked ? 'Tracking edits' : 'Not tracking',
			});
			if (locked && activeNote && activeNote.path !== locked.path) {
				bar.createDiv({
					cls: 'markup-reviewer-track-warn',
					text: `You're in ${activeNote.name}: edits here aren't tracked. The buttons act on ${locked.name}.`,
				});
			}
		} else {
			title.setText('Open a note to track its edits');
		}

		const actions = bar.createDiv('markup-reviewer-track-row markup-reviewer-track-actions');
		if (Date.now() < this.pushedUntil) {
			actions.addClass('is-pushed');
			actions.setAttribute('aria-label', 'Pushed to GitHub');
		} else if (file)
			actions.addClass(paused ? 'is-paused' : tracked ? 'is-tracking' : 'is-stopped');
		const buttons: HTMLButtonElement[] = [];
		const action = (
			label: string,
			aria: string,
			enabled: boolean,
			run: (f: TFile) => Promise<void>,
		): void => {
			const b = actions.createEl('button', { text: label, attr: { 'aria-label': aria } });
			b.disabled = !enabled || this.trackRunning;
			buttons.push(b);
			b.onclick = async () => {
				if (!file || this.trackRunning) return;
				this.trackRunning = true;
				for (const x of buttons) x.disabled = true;
				try {
					await run(file);
				} finally {
					this.trackRunning = false;
					this.renderTrackBar();
				}
			};
		};
		action('Start', 'Start tracking edits in this note', !!file && !tracked, (f) =>
			tracker.start(f),
		);
		action('Stop', 'Stop: commit and push to GitHub', tracked, (f) => tracker.stop(f));
		if (paused) action('Resume', 'Resume tracking', true, (f) => tracker.resume(f));
		else action('Pause', 'Pause tracking without pushing', tracked, (f) => tracker.pause(f));
		action('Sub', 'Submit: push this version as "Submitted version {submitstamp}"', !!file, (f) =>
			tracker.submit(f),
		);

		const modes = bar.createDiv('markup-reviewer-track-row markup-reviewer-track-modes');
		const mode = (label: string, aria: string, m: TrackMode): void => {
			const b = modes.createEl('button', { text: label, attr: { 'aria-label': aria } });
			if (tracker.mode === m) b.addClass('is-active');
			b.disabled = !tracked || paused;
			b.onclick = () => void tracker.setMode(m);
		};
		mode('Orig', 'Show the original (read-only)', 'original');
		mode('Mark', 'Show the markup', 'markup');
		mode('Final', 'Show the final text', 'final');
		this.renderEdits();
	}

	/**
	 * The tracked note's edits, one row each in document order: the first 15
	 * characters of the deleted text (red, struck through) and of the added text
	 * (green), as in the editor; moves in purple. Click a row to jump to it.
	 */
	renderEdits(): void {
		const el = this.editsEl;
		if (!el) return;
		const latest = this.plugin.tracker.latestMarks();
		const rows = latest ? editRows(latest.text, latest.marks) : [];
		const key = latest
			? `${latest.path}\u0000${rows.map((r) => `${r.kind}\u0001${r.at}\u0001${r.old}\u0001${r.new}`).join('\u0002')}`
			: '';
		if (key === this.editsKey) return;
		this.editsKey = key;
		el.empty();
		el.toggle(!!latest);
		if (!latest) return;

		const head = el.createDiv('markup-reviewer-edits-head');
		head.createSpan({ cls: 'markup-reviewer-edits-title', text: `Edits (${rows.length})` });
		if (rows.length === 0) {
			el.createDiv({ cls: 'markup-reviewer-edits-none', text: 'No edits yet.' });
			return;
		}
		head.createSpan({
			cls: 'markup-reviewer-edits-stats',
			text: describeStats(markStats(latest.text, latest.marks)),
		});
		const list = el.createDiv('markup-reviewer-edits-list');
		for (const row of rows.slice(0, MAX_EDIT_ROWS)) this.renderEditRow(list, latest, row);
		if (rows.length > MAX_EDIT_ROWS)
			list.createDiv({
				cls: 'markup-reviewer-edits-none',
				text: `…and ${rows.length - MAX_EDIT_ROWS} more`,
			});
	}

	private renderEditRow(
		list: HTMLElement,
		latest: { path: string; text: string },
		row: EditRow,
	): void {
		const item = list.createDiv({
			cls: 'markup-reviewer-edit-row',
			attr: { role: 'button', tabindex: '0' },
		});
		item.createSpan({ cls: 'markup-reviewer-edit-line', text: `L${lineOf(latest.text, row.at)}` });
		const text = item.createSpan('markup-reviewer-edit-text');
		const both = row.kind === 'replace';
		const n = both ? SNIPPET_HALF : 2 * SNIPPET_HALF;
		if (row.old) text.createSpan({ cls: 'markup-reviewer-track-del', text: snippet(row.old, n) });
		if (both) text.appendText(' ');
		if (row.new)
			text.createSpan({
				cls: row.kind === 'move' ? 'markup-reviewer-track-move' : 'markup-reviewer-track-add',
				text: snippet(row.new, n),
			});
		const full =
			row.kind === 'replace'
				? `Replace "${row.old}" with "${row.new}"`
				: row.kind === 'del'
					? `Delete "${row.old}"`
					: row.kind === 'move'
						? `Moved or pasted "${row.new}"`
						: `Add "${row.new}"`;
		item.setAttribute('aria-label', full.length > 300 ? `${full.slice(0, 300)}…` : full);
		const go = (): void => void this.jumpTo(latest.path, row.at);
		item.onclick = go;
		item.addEventListener('keydown', (ev) => {
			if (ev.key === 'Enter' || ev.key === ' ') {
				ev.preventDefault();
				go();
			}
		});
	}

	/** Open `path` (or switch to it) and put the cursor at `offset`. */
	private async jumpTo(path: string, offset: number): Promise<void> {
		let leaf = this.app.workspace
			.getLeavesOfType('markdown')
			.find((l) => l.view instanceof MarkdownView && l.view.file?.path === path);
		if (!leaf) {
			const file = this.app.vault.getFileByPath(path);
			if (!file) return;
			leaf = this.app.workspace.getLeaf(false);
			await leaf.openFile(file);
		}
		await this.app.workspace.revealLeaf(leaf);
		this.app.workspace.setActiveLeaf(leaf, { focus: true });
		const view = leaf.view;
		if (!(view instanceof MarkdownView)) return;
		const ed = view.editor;
		const pos = ed.offsetToPos(Math.min(offset, ed.getValue().length));
		ed.setCursor(pos);
		ed.scrollIntoView({ from: pos, to: pos }, true);
	}

	render(): void {
		const root = this.ensureLayout().body;
		root.empty();
		const s = this.session;
		root.removeClass('is-empty');
		this.contentEl.toggleClass('has-session', !!s && !this.busy);

		if (this.busy) {
			const box = root.createDiv('markup-reviewer-busy');
			box.createDiv('markup-reviewer-spinner');
			box.createDiv({ text: this.busy.message });
			const abort = this.busy.abort;
			box.createEl('button', { text: 'Cancel' }).onclick = () => abort.abort();
			return;
		}

		if (this.error) {
			const err = root.createDiv('markup-reviewer-error');
			err.createEl('strong', { text: 'Could not read the scan. ' });
			err.appendText(this.error);
		}

		if (!s) {
			// No review: the Review markup button sits at the bottom of the panel.
			root.addClass('is-empty');
			const empty = root.createDiv('markup-reviewer-empty');
			empty.createEl('p', {
				text: 'Open the note you printed, then pick the scan of your marked-up printout.',
			});
			const btn = empty.createEl('button', { text: 'Review markup…', cls: 'mod-cta' });
			btn.onclick = () => void this.plugin.startFromActiveNote();
			return;
		}

		this.renderHeader(root, s);

		if (s.notes) {
			const det = root.createEl('details', { cls: 'markup-reviewer-notes' });
			det.createEl('summary', { text: 'Notes from the scan' });
			det.createEl('p', { text: s.notes });
		}

		if (s.edits.length === 0) {
			root.createEl('p', {
				cls: 'markup-reviewer-empty',
				text: 'Claude found no pen marks to turn into edits.',
			});
			return;
		}

		const doc = this.findEditor()?.getValue() ?? null;
		const list = root.createDiv('markup-reviewer-list');
		for (const edit of s.edits) this.renderCard(list, edit, doc);
	}

	private renderHeader(root: HTMLElement, s: ReviewSession): void {
		const head = root.createDiv('markup-reviewer-head');
		const note = head.createDiv('markup-reviewer-note');
		const link = note.createEl('a', { text: s.notePath.replace(/\.md$/, '').split('/').pop() });
		link.onclick = () => void this.ensureEditor();
		head.createDiv({ cls: 'markup-reviewer-sub', text: `Scan: ${s.pdfName}` });

		const done = s.edits.filter((e) => e.status === 'implemented').length;
		const skipped = s.edits.filter((e) => e.status === 'skipped').length;
		const pending = s.edits.length - done - skipped;
		head.createDiv({
			cls: 'markup-reviewer-sub',
			text: `${pending} pending · ${done} implemented · ${skipped} skipped`,
		});

		const bar = head.createDiv('markup-reviewer-toolbar');
		const undoBtn = bar.createEl('button', {
			text: `Undo (${this.plugin.undo.size})`,
			attr: { 'aria-label': 'Undo the last implement or skip action' },
		});
		undoBtn.disabled = this.plugin.undo.size === 0;
		undoBtn.onclick = () => void this.undoLast();

		const nextBtn = bar.createEl('button', { text: 'Next pending' });
		nextBtn.disabled = pending === 0;
		nextBtn.onclick = () => {
			const n = this.nextPending(this.selectedId ?? s.edits[s.edits.length - 1].id);
			if (n) void this.select(n, true);
		};

		bar.createEl('button', {
			text: 'Clear marks',
			attr: { 'aria-label': 'Remove the green/red highlights from the note' },
		}).onclick = () => this.clearMarks();

		bar.createEl('button', { text: 'End review' }).onclick = () => void this.endReview();
	}

	private renderCard(list: HTMLElement, edit: ReviewEdit, doc: string | null): void {
		const card = list.createDiv('markup-reviewer-card');
		card.dataset.id = edit.id;
		card.addClass(`is-${edit.status}`);
		if (edit.id === this.selectedId) card.addClass('is-selected');
		card.addEventListener('click', (ev) => {
			const t = ev.target as HTMLElement;
			if (t.closest('button, textarea')) return;
			void this.select(edit.id, true);
		});

		const top = card.createDiv('markup-reviewer-card-top');
		top.createSpan({
			cls: `markup-reviewer-ink markup-reviewer-ink-${edit.ink}`,
			attr: { 'aria-label': `${edit.ink} ink` },
		});
		top.createSpan({
			cls: 'markup-reviewer-where',
			text: `p${edit.page}${edit.line !== null ? ` · L${edit.line}` : ''}`,
		});
		top.createSpan({ cls: 'markup-reviewer-kind', text: KIND_LABEL[edit.kind] });
		if (edit.confidence !== 'high')
			top.createSpan({
				cls: `markup-reviewer-conf is-${edit.confidence}`,
				text: `${edit.confidence} confidence`,
			});
		if (edit.status !== 'pending')
			top.createSpan({ cls: 'markup-reviewer-status', text: edit.status });

		if (edit.mark) card.createDiv({ cls: 'markup-reviewer-mark', text: edit.mark });

		if (edit.original) {
			card.createDiv({ cls: 'markup-reviewer-original', text: edit.original });
		}

		if (edit.status !== 'pending') {
			const row = card.createDiv('markup-reviewer-actions');
			if (edit.draft) card.createDiv({ cls: 'markup-reviewer-final', text: edit.draft });
			if (edit.status === 'skipped')
				row.createEl('button', { text: 'Restore' }).onclick = () => this.restore(edit);
			return;
		}

		const box = card.createEl('textarea', {
			cls: 'markup-reviewer-text',
			attr: {
				rows: String(Math.min(8, Math.max(2, Math.ceil(edit.draft.length / 40)))),
				placeholder:
					edit.kind === 'delete'
						? 'Deletes the text above. Type here to replace it instead.'
						: edit.kind === 'comment'
							? 'Type the text to put in place of the passage above, or Skip.'
							: 'Text to insert',
			},
		});
		box.value = edit.draft;
		box.addEventListener('focus', () => {
			if (this.selectedId !== edit.id) void this.select(edit.id, true);
		});
		box.addEventListener('input', () => {
			edit.draft = box.value;
			card.toggleClass('is-edited', edit.draft !== edit.replacement);
			this.updatePreview(false);
			this.plugin.saveSessionSoon();
		});
		box.addEventListener('keydown', (ev) => {
			if (ev.key === 'Enter' && (ev.metaKey || ev.ctrlKey)) {
				ev.preventDefault();
				void this.implement(edit);
			}
		});
		if (edit.draft !== edit.replacement) card.addClass('is-edited');

		if (doc !== null) {
			const plan = planChange(doc, edit, edit.draft);
			if (!plan) {
				card.createDiv({
					cls: 'markup-reviewer-warn',
					text: 'Not found in the note. Select the text (or place the cursor) in the note and click Use selection.',
				});
			} else if (plan.located.how !== 'exact') {
				card.createDiv({ cls: 'markup-reviewer-hint', text: HOW_LABEL[plan.located.how] });
			}
		}

		const row = card.createDiv('markup-reviewer-actions');
		const impl = row.createEl('button', { cls: 'mod-cta' });
		impl.setText(isBareComment(edit) ? 'Resolve' : 'Implement');
		impl.setAttr('aria-label', 'Apply to the note (Ctrl/Cmd+Enter in the text box)');
		impl.onclick = () => void this.implement(edit);
		row.createEl('button', { text: 'Skip' }).onclick = () => this.skip(edit);
		const sel = row.createEl('button', {
			cls: 'markup-reviewer-sel',
			attr: { 'aria-label': 'Re-anchor this edit on the text selected in the note' },
		});
		setIcon(sel, 'text-cursor-input');
		sel.appendText(' Use selection');
		sel.onclick = () => this.useSelection(edit);
	}
}
