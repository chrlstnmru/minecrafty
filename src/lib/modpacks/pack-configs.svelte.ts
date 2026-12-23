import { CONFIG_SIDES, DEFAULT_SIDE } from '#lib/config-sides.js';
import { FileDrafts, type DraftsAdapter, type FileRead } from '#lib/files/file-drafts.svelte.js';
import { buildFileTree, canMoveInto, topLevelPaths } from '#lib/files/file-tree.js';
import {
	changesOf,
	countChanges,
	originalOf,
	stageDelete,
	stageMove,
	undoStaged,
	viewOf,
	type Changes,
	type ServerFile,
	type Staged
} from '#lib/modpacks/pack-changes.js';
import { joinPath, nameOf, parentOf, rebase, under } from '#lib/paths.js';

// Reactive state machine for a pack's Configs tab: owns staged moves/deletes, all-or-none move
// validation, draft clashes, empty folders, target folder, and derived checkbox selection.

export type PackConfigItem = {
	path: string;
	size: number;
	pending?: boolean;
	deleted?: boolean;
	moved?: boolean;
	original?: string;
};

export type PackConfigsAdapter = {
	read(path: string): FileRead | null;
	save(changes: Changes): Promise<{ hashes: Record<string, string> }>;
	report(message: string): void;
	models?: DraftsAdapter['models'];
};

export class PackConfigs {
	readonly drafts: FileDrafts;

	// Moves and deletes wait here, by where each file is on the server now, until Save all.
	private staged = $state<Staged>({});

	// Folders that are new here or lost their last file stay in the tree until reloaded or deleted.
	emptyFolders = $state<string[]>([]);

	// Where New file, New folder and Upload put things: the last folder or file picked, else overrides.
	targetDir = $state('');

	// Raw checked paths; `selection` filters out non-choosable rows so undoing a delete restores selection.
	private rawSelection = $state<ReadonlySet<string>>(new Set());

	private readonly files: () => ServerFile[];
	private readonly report: (message: string) => void;

	constructor(keyPrefix: string, files: () => ServerFile[], adapter: PackConfigsAdapter) {
		this.files = files;
		this.report = adapter.report;

		this.drafts = new FileDrafts(keyPrefix, {
			read: (path) => {
				const original = originalOf(this.view, path);
				return original === undefined ? null : adapter.read(original);
			},
			save: async (sent, only) => {
				const originals = new Set(
					(only ?? []).flatMap((path) => {
						const original = originalOf(this.view, path);
						return original === undefined ? [] : [original];
					})
				);
				const sentStaged: Staged = only
					? Object.fromEntries(
							Object.entries(this.staged).filter(([original]) => originals.has(original))
						)
					: this.staged;
				const changes = changesOf(this.view, sentStaged, sent);
				if (!changes.moves.length && !changes.deletes.length && !changes.writes.length) return null;
				const count = countChanges(this.view, sentStaged, sent);
				const { hashes } = await adapter.save(changes);
				this.staged = Object.fromEntries(
					Object.entries(this.staged).filter(([original]) => !(original in sentStaged))
				);
				return { hashes, count };
			},
			count: (unsaved) => countChanges(this.view, this.staged, unsaved),
			shownAt: (named) =>
				this.view.find((f) => f.original === named || f.path === named)?.path ?? named,
			onDiscardAll: () => {
				for (const item of this.view) if (item.moved) this.drafts.rekey(item.path, item.original);
				this.staged = {};
			},
			report: adapter.report,
			models: adapter.models
		});
	}

	readonly view = $derived.by(() => viewOf(this.files(), this.staged));

	readonly listed: PackConfigItem[] = $derived.by(() => [
		...this.view.map((f) => ({ ...f })),
		...Object.entries(this.drafts.byPath)
			.filter(([path, d]) => d.isNew && !this.view.some((f) => f.path === path))
			.map(([path]) => ({ path, size: 0, pending: true }))
	]);

	readonly tree = $derived(buildFileTree(this.listed, [...CONFIG_SIDES, ...this.emptyFolders]));

	readonly folderPaths = $derived(
		new Set(
			[...this.listed.map((f) => parentOf(f.path)), ...CONFIG_SIDES, ...this.emptyFolders].flatMap(
				(path) => {
					const parts = path ? path.split('/') : [];
					return parts.map((_, index) => parts.slice(0, index + 1).join('/'));
				}
			)
		)
	);

	readonly target = $derived(
		this.targetDir && this.folderPaths.has(this.targetDir) ? this.targetDir : DEFAULT_SIDE
	);

	choosable(path: string): boolean {
		return this.listed.some((f) => !f.deleted && under(f.path, path));
	}

	readonly selection: ReadonlySet<string> = $derived(
		new Set([...this.rawSelection].filter((path) => this.choosable(path)))
	);

	readonly chosen = $derived(topLevelPaths(this.selection));

	readonly chosenItems = $derived(
		this.listed.filter((f) => !f.deleted && this.chosen.some((path) => under(f.path, path)))
	);

	readonly chosenLabel = $derived.by(() => {
		const folders = this.chosen.filter((path) => !this.listed.some((f) => f.path === path)).length;
		const loose = this.chosen.length - folders;
		return [
			folders ? `${folders} ${folders === 1 ? 'folder' : 'folders'}` : '',
			loose ? `${loose} ${loose === 1 ? 'file' : 'files'}` : ''
		]
			.filter(Boolean)
			.join(' and ');
	});

	// the zip is made from what is on the server, so a file that is new or waiting to move is not in it yet
	readonly canDownload = $derived(this.chosenItems.every((f) => !f.pending && !f.moved));

	setSelection(next: ReadonlySet<string>) {
		this.rawSelection = next;
	}

	clearSelection() {
		this.rawSelection = new Set();
	}

	selectFile(path: string) {
		this.targetDir = parentOf(path);
		this.drafts.show(path);
	}

	selectFolder(path: string) {
		this.targetDir = path;
	}

	createFolder(path: string) {
		if (!this.emptyFolders.includes(path)) this.emptyFolders = [...this.emptyFolders, path];
		this.targetDir = path;
	}

	createFile(path: string) {
		this.targetDir = parentOf(path);
		this.drafts.show(path, { created: true });
	}

	private keepFolder(dir: string) {
		if (dir && !this.emptyFolders.includes(dir)) this.emptyFolders = [...this.emptyFolders, dir];
	}

	private forgetFolder(path: string) {
		this.emptyFolders = this.emptyFolders.filter((folder) => !under(folder, path));
		if (under(this.targetDir, path)) this.targetDir = parentOf(path);
		this.drafts.drop(path);
	}

	/** Stages deleting files and folders (by where they show): they stay struck through until saved. */
	deletePaths(paths: string[]) {
		let next = this.staged;
		for (const path of paths) {
			const current = viewOf(this.files(), next);
			if (current.some((f) => !f.deleted && under(f.path, path))) this.keepFolder(parentOf(path));
			next = stageDelete(current, next, path);
			this.forgetFolder(path);
		}
		this.staged = next;
	}

	/**
	 * Stages moving files and folders (by where they show), all or none: a name that is taken or a
	 * folder going into itself refuses the lot. New files and empty folders just change path.
	 */
	movePaths(moves: { from: string; to: string }[]): boolean {
		let next = this.staged;
		const onServer: string[] = [];
		for (const { from, to } of moves) {
			const current = viewOf(this.files(), next);
			const here = current.some((f) => !f.deleted && under(f.path, from));
			const heldHere =
				Object.keys(this.drafts.byPath).some((path) => under(path, from)) ||
				this.emptyFolders.some((folder) => under(folder, from));
			if (!here && !heldHere) {
				this.report(`${from} not found`);
				return false;
			}
			const taken = Object.entries(this.drafts.byPath).find(
				([path, d]) =>
					d.isNew &&
					under(path, from) &&
					current.some((f) => f.path === rebase(path, from, to) && !under(f.path, from))
			);
			if (taken) {
				this.report(`${rebase(taken[0], from, to)} already exists`);
				return false;
			}
			if (!here) continue;
			const result = stageMove(current, next, from, to);
			if ('error' in result) {
				this.report(result.error);
				return false;
			}
			next = result.staged;
			onServer.push(from);
		}
		this.staged = next;
		for (const { from, to } of moves) {
			if (onServer.includes(from)) this.keepFolder(parentOf(from));
			this.emptyFolders = this.emptyFolders.map((folder) => rebase(folder, from, to));
			this.targetDir = rebase(this.targetDir, from, to);
			this.drafts.rekey(from, to);
		}
		return true;
	}

	/** Drops dragged files or folders into `folder`, keeping each item's own name. */
	moveInto(from: string[], folder: string): boolean {
		if (!canMoveInto(from, folder)) return false;
		const moves = from
			.map((path) => ({ from: path, to: joinPath(folder, nameOf(path)) }))
			.filter((move) => move.from !== move.to);
		const ok = this.movePaths(moves);
		if (ok && from.length > 1) this.clearSelection();
		return ok;
	}

	/** Takes one staged move or delete away, by where the file is on the server. */
	undoChange(original: string | undefined): boolean {
		const item = this.view.find((f) => f.original === original);
		if (!original || !item) return false;
		if (item.moved) {
			if (this.listed.some((f) => f.path === original)) {
				this.report(`${original} is taken now`);
				return false;
			}
			this.drafts.rekey(item.path, original);
		}
		this.staged = undoStaged(this.staged, original);
		return true;
	}

	destroy() {
		this.drafts.destroy();
	}
}
