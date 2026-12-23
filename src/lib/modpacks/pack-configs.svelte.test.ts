import { flushSync } from 'svelte';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { FileRead, FileText } from '#lib/files/file-drafts.svelte.js';

import { PackConfigs, type PackConfigsAdapter } from './pack-configs.svelte';

function reactive<T>(value: T) {
	const box = $state(value);
	return box;
}

const cleanups: (() => void)[] = [];
afterEach(() => {
	for (const stop of cleanups.splice(0)) stop();
});

function harness(initial: Record<string, string>) {
	const disk = reactive({
		files: Object.entries(initial).map(([path, c]) => ({ path, size: c.length }))
	});
	const contents = new Map(Object.entries(initial));
	const report = vi.fn();
	const save = vi.fn<PackConfigsAdapter['save']>(async (changes) => {
		for (const d of changes.deletes) contents.delete(d);
		for (const m of changes.moves) {
			const c = contents.get(m.from) ?? '';
			contents.delete(m.from);
			contents.set(m.to, c);
		}
		for (const w of changes.writes) contents.set(w.path, w.content);
		disk.files = [...contents.entries()].map(([path, c]) => ({ path, size: c.length }));
		return {
			hashes: Object.fromEntries(changes.writes.map((w) => [w.path, `h:${w.content}`]))
		};
	});

	function read(path: string): FileRead | null {
		if (!contents.has(path)) return null;
		const text: FileText = { content: contents.get(path)!, hash: `h:${contents.get(path)}` };
		const box = reactive({ current: text });
		return {
			get current() {
				return box.current;
			},
			error: undefined,
			loading: false,
			refresh: async () => {
				box.current = { content: contents.get(path)!, hash: `h:${contents.get(path)}` };
			},
			then: (ok, fail) => Promise.resolve(box.current).then(ok, fail)
		};
	}

	let configs!: PackConfigs;
	const stop = $effect.root(() => {
		configs = new PackConfigs('pack-1', () => disk.files, {
			read,
			save,
			report,
			models: { dispose: () => {}, disposeAll: () => {} }
		});
	});
	cleanups.push(() => {
		configs.destroy();
		stop();
	});
	return { configs, report, save, disk };
}

describe('PackConfigs', () => {
	it('keeps a folder in emptyFolders when its last file is deleted, and forgets it when deleted', () => {
		const { configs } = harness({ 'overrides/config/a.toml': 'a=1' });
		configs.selectFolder('overrides/config');
		expect(configs.target).toBe('overrides/config');

		configs.deletePaths(['overrides/config/a.toml']);
		flushSync();
		expect(configs.emptyFolders).toContain('overrides/config');
		expect(configs.view.find((f) => f.original === 'overrides/config/a.toml')?.deleted).toBe(true);

		configs.deletePaths(['overrides/config']);
		flushSync();
		expect(configs.emptyFolders).not.toContain('overrides/config');
		expect(configs.target).toBe('overrides');
	});

	it('derives selection so a deleted row comes back selected when undone', () => {
		const { configs } = harness({
			'overrides/config/a.toml': 'a=1',
			'overrides/config/b.toml': 'b=1'
		});
		configs.setSelection(new Set(['overrides/config/a.toml', 'overrides/config/b.toml']));
		expect([...configs.selection].sort()).toEqual([
			'overrides/config/a.toml',
			'overrides/config/b.toml'
		]);

		configs.deletePaths(['overrides/config/a.toml']);
		flushSync();
		expect([...configs.selection]).toEqual(['overrides/config/b.toml']);

		configs.undoChange('overrides/config/a.toml');
		flushSync();
		expect([...configs.selection].sort()).toEqual([
			'overrides/config/a.toml',
			'overrides/config/b.toml'
		]);
	});

	it('enforces all-or-none movePaths and blocks clashes with unsaved new drafts', () => {
		const { configs, report } = harness({
			'overrides/config/a.toml': 'a=1',
			'overrides/config/b.toml': 'b=1',
			'overrides/other/taken.toml': 'x=1'
		});

		// second move clashes with existing file -> neither move applies
		expect(
			configs.movePaths([
				{ from: 'overrides/config/a.toml', to: 'overrides/other/a.toml' },
				{ from: 'overrides/config/b.toml', to: 'overrides/other/taken.toml' }
			])
		).toBe(false);
		expect(report).toHaveBeenCalledWith('overrides/other/taken.toml already exists');
		expect(configs.view.every((f) => !f.moved)).toBe(true);

		// new unsaved draft moved onto an existing server file is refused
		configs.createFile('overrides/config/taken.toml');
		flushSync();
		expect(
			configs.movePaths([{ from: 'overrides/config/taken.toml', to: 'overrides/other/taken.toml' }])
		).toBe(false);
		expect(configs.listed.some((f) => f.path === 'overrides/config/taken.toml' && f.pending)).toBe(
			true
		);
	});

	it('moves files, rebases emptyFolders and targetDir, and refuses undo when original path is taken', () => {
		const { configs, report } = harness({ 'overrides/config/a.toml': 'a=1' });
		configs.createFolder('overrides/config/sub');
		configs.selectFolder('overrides/config/sub');

		expect(configs.movePaths([{ from: 'overrides/config', to: 'server-overrides/config' }])).toBe(
			true
		);
		flushSync();
		expect(configs.view[0]).toMatchObject({
			original: 'overrides/config/a.toml',
			path: 'server-overrides/config/a.toml',
			moved: true
		});
		expect(configs.emptyFolders).toContain('server-overrides/config/sub');
		expect(configs.target).toBe('server-overrides/config/sub');

		// a new draft takes the original path -> undo is refused
		configs.createFile('overrides/config/a.toml');
		flushSync();
		expect(configs.undoChange('overrides/config/a.toml')).toBe(false);
		expect(report).toHaveBeenCalledWith('overrides/config/a.toml is taken now');
	});

	it('marks canDownload false when any chosen file is new or moved', () => {
		const { configs } = harness({ 'overrides/config/a.toml': 'a=1' });
		configs.setSelection(new Set(['overrides/config/a.toml']));
		expect(configs.canDownload).toBe(true);

		configs.moveInto(['overrides/config/a.toml'], 'server-overrides');
		flushSync();
		configs.setSelection(new Set(['server-overrides/a.toml']));
		expect(configs.canDownload).toBe(false);
	});
});
