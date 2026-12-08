import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('#lib/server/loaders.js', async (original) => ({
	...(await original<typeof import('#lib/server/loaders.js')>()),
	isKnownVersion: async () => true,
	latestBuild: async (_loader: string, mc: string) => `build-${mc}`
}));

const { db } = await import('#lib/server/db/index.js');
const { localPacks } = await import('#lib/server/db/schema.js');
const { assertMayWriteCode } = await import('#lib/files/server/file-policy.js');
const P = await import('./local-packs');
const PC = await import('./pack-configs');

const enc = (text: string) => new TextEncoder().encode(text);
const saveOne = (packId: number, rel: string, bytes: Uint8Array) =>
	PC.saveOverrides(packId, [{ rel, bytes }]);

// The config file API as seen from inside overrides/, where the cases below are written: paths go
// in without their folder and come back without it. The three folders have their own tests.
const inO = (path: string) => `overrides/${path}`;
const outO = (path: string) => path.replace(/^overrides\//, '');
type Changes = Parameters<typeof PC.applyOverrideChanges>[1];
const C = {
	saveOverride: (id: number, rel: string, bytes: Uint8Array) => saveOne(id, inO(rel), bytes),
	saveOverrides: (id: number, files: { rel: string; bytes: Uint8Array }[]) =>
		PC.saveOverrides(
			id,
			files.map((f) => ({ ...f, rel: inO(f.rel) }))
		),
	listOverrides: (id: number) => PC.listOverrides(id).map((f) => ({ ...f, path: outO(f.path) })),
	readOverrideText: (id: number, rel: string) => PC.readOverrideText(id, inO(rel)),
	exportOverridesZip(id: number, paths: string[]) {
		const zip = PC.exportOverridesZip(id, paths.map(inO));
		return { ...zip, entries: zip.entries.map((e) => ({ ...e, name: outO(e.name) })) };
	},
	async applyOverrideChanges(id: number, changes: Changes, check?: (path: string) => void) {
		try {
			const result = await PC.applyOverrideChanges(
				id,
				{
					moves: changes.moves.map((m) => ({ from: inO(m.from), to: inO(m.to) })),
					deletes: changes.deletes.map(inO),
					writes: changes.writes.map((w) => ({
						...w,
						path: inO(w.path),
						...(w.original === undefined ? {} : { original: inO(w.original) })
					}))
				},
				check && ((path) => check(outO(path)))
			);
			const hashes = Object.entries(result.hashes).map(([k, v]) => [outO(k), v]);
			return { ...result, hashes: Object.fromEntries(hashes) as Record<string, string> };
		} catch (e) {
			if (e instanceof Error && 'path' in e) Object.assign(e, { path: outO(String(e.path)) });
			throw e;
		}
	}
};

beforeEach(() => {
	db.delete(localPacks).run();
});

const make = () => P.createPack({ name: 'My pack', loader: 'fabric', mcVersion: '1.21.1' });

describe('config files', () => {
	const put = (packId: number, files: Record<string, string>) =>
		C.saveOverrides(
			packId,
			Object.entries(files).map(([rel, text]) => ({ rel, bytes: enc(text) }))
		);
	const paths = (packId: number) => C.listOverrides(packId).map((f) => f.path);
	const hashOf = (packId: number, rel: string) => C.readOverrideText(packId, rel).hash;
	const revision = (packId: number) => P.getPack(packId).revision;
	const none = { moves: [], deletes: [], writes: [] };

	it('stores files by path, lists them, and refuses a path that leaves the folder', async () => {
		const pack = await make();
		await C.saveOverride(pack.id, 'config/sodium.json', enc('{}'));
		expect(C.listOverrides(pack.id)).toEqual([{ path: 'config/sodium.json', size: 2 }]);
		await expect(C.saveOverride(pack.id, '../escape.txt', new Uint8Array())).rejects.toThrow(
			'unsafe'
		);
	});

	it('stores several files as one revision, and writes none when one path leaves the folder', async () => {
		const pack = await make();
		await C.saveOverrides(pack.id, [
			{ rel: 'config/a.toml', bytes: enc('x') },
			{ rel: 'config/sub/b.toml', bytes: enc('x') }
		]);
		expect(revision(pack.id)).toBe(pack.revision + 1);
		expect(paths(pack.id)).toEqual(['config/a.toml', 'config/sub/b.toml']);

		await expect(
			C.saveOverrides(pack.id, [
				{ rel: 'config/c.toml', bytes: enc('x') },
				{ rel: '../d.toml', bytes: enc('x') }
			])
		).rejects.toThrow('unsafe');
		expect(paths(pack.id)).toHaveLength(2);
		expect(revision(pack.id)).toBe(pack.revision + 1);
	});

	it('reads a file as text with a hash, and refuses a missing or binary one, or one too large', async () => {
		const pack = await make();
		await put(pack.id, { 'a.txt': 'one', 'bom.txt': '\uFEFFhi' });
		expect(C.readOverrideText(pack.id, 'a.txt')).toMatchObject({ content: 'one', size: 3 });
		expect(C.readOverrideText(pack.id, 'bom.txt').content).toBe('\uFEFFhi');
		await C.saveOverride(pack.id, 'blob.json', new Uint8Array([123, 0, 125]));
		expect(() => C.readOverrideText(pack.id, 'blob.json')).toThrow('binary');
		expect(() => C.readOverrideText(pack.id, 'missing.json')).toThrow('not found');
		await C.saveOverride(pack.id, 'big.txt', new Uint8Array(2 * 1024 * 1024 + 1));
		expect(() => C.readOverrideText(pack.id, 'big.txt')).toThrow('too large');
	});

	describe('applying changes together', () => {
		it('does moves, deletes, edits and new files as one revision', async () => {
			const pack = await make();
			await put(pack.id, {
				'config/a.toml': 'a = 1',
				'config/sub/b.toml': 'b = 1',
				'old/c.json': '{}',
				'keep.txt': 'keep'
			});
			const before = revision(pack.id);
			const result = await C.applyOverrideChanges(pack.id, {
				moves: [{ from: 'config/a.toml', to: 'moved/a.toml' }],
				deletes: ['old/c.json'],
				writes: [
					{
						path: 'keep.txt',
						original: 'keep.txt',
						baseHash: hashOf(pack.id, 'keep.txt'),
						content: 'kept!'
					},
					{ path: 'config/new.toml', content: 'n = 1' }
				]
			});
			expect(result.changed).toBe(4);
			expect(result.hashes['keep.txt']).toBe(hashOf(pack.id, 'keep.txt'));
			expect(paths(pack.id)).toEqual([
				'config/new.toml',
				'config/sub/b.toml',
				'keep.txt',
				'moved/a.toml'
			]);
			expect(C.readOverrideText(pack.id, 'keep.txt').content).toBe('kept!');
			expect(revision(pack.id)).toBe(before + 1);
		});

		it('writes an edited file at the place it is moved to, built on the text it was opened as', async () => {
			const pack = await make();
			await put(pack.id, { 'a.toml': 'a = 1' });
			await C.applyOverrideChanges(pack.id, {
				moves: [{ from: 'a.toml', to: 'config/a.toml' }],
				deletes: [],
				writes: [
					{
						path: 'config/a.toml',
						original: 'a.toml',
						baseHash: hashOf(pack.id, 'a.toml'),
						content: 'a = 2'
					}
				]
			});
			expect(paths(pack.id)).toEqual(['config/a.toml']);
			expect(C.readOverrideText(pack.id, 'config/a.toml').content).toBe('a = 2');
		});

		it('lets two files swap places, and a move land on the name a delete frees', async () => {
			const pack = await make();
			await put(pack.id, { 'a.txt': 'A', 'b.txt': 'B', 'c.txt': 'C' });
			await C.applyOverrideChanges(pack.id, {
				moves: [
					{ from: 'a.txt', to: 'b.txt' },
					{ from: 'b.txt', to: 'a.txt' },
					{ from: 'c.txt', to: 'd.txt' }
				],
				deletes: [],
				writes: []
			});
			expect(C.readOverrideText(pack.id, 'a.txt').content).toBe('B');
			expect(C.readOverrideText(pack.id, 'b.txt').content).toBe('A');
			expect(C.readOverrideText(pack.id, 'd.txt').content).toBe('C');

			await C.applyOverrideChanges(pack.id, {
				moves: [{ from: 'd.txt', to: 'a.txt' }],
				deletes: ['a.txt'],
				writes: []
			});
			expect(C.readOverrideText(pack.id, 'a.txt').content).toBe('C');
		});

		it('removes a folder that lost its last file, but not the ones that still hold something', async () => {
			const pack = await make();
			await put(pack.id, { 'a/b/c.txt': '1', 'a/d.txt': '2', 'x/y/z.txt': '3' });
			await C.applyOverrideChanges(pack.id, {
				moves: [{ from: 'a/b/c.txt', to: 'c.txt' }],
				deletes: ['x/y/z.txt'],
				writes: []
			});
			const overrides = join(P.packDir(pack.id), 'overrides');
			expect(existsSync(join(overrides, 'a/b'))).toBe(false);
			expect(existsSync(join(overrides, 'a'))).toBe(true);
			expect(existsSync(join(overrides, 'x'))).toBe(false);
			expect(existsSync(overrides)).toBe(true);
		});

		it('names the refused path, and says when a file changed since it was opened', async () => {
			const pack = await make();
			await put(pack.id, { 'a.txt': 'A', 'b.txt': 'B' });
			const stale = { path: 'a.txt', original: 'a.txt', baseHash: 'f'.repeat(40), content: 'A!' };
			await expect(
				C.applyOverrideChanges(pack.id, { moves: [], deletes: [], writes: [stale] })
			).rejects.toMatchObject({ path: 'a.txt', kind: 'stale' });
			await expect(
				C.applyOverrideChanges(pack.id, {
					moves: [{ from: 'b.txt', to: 'a.txt' }],
					deletes: [],
					writes: []
				})
			).rejects.toMatchObject({ path: 'a.txt', kind: 'refused' });
			await expect(
				C.applyOverrideChanges(pack.id, { moves: [], deletes: ['nope.txt'], writes: [] })
			).rejects.toMatchObject({ path: 'nope.txt', kind: 'refused' });
		});

		it('changes nothing, and adds no revision, when one part is refused', async () => {
			const pack = await make();
			await put(pack.id, { 'a.txt': 'A', 'b.txt': 'B', 'dir/c.txt': 'C' });
			const before = revision(pack.id);
			const refuse = async (changes: Changes, message: string) => {
				await expect(C.applyOverrideChanges(pack.id, changes, undefined)).rejects.toThrow(message);
				expect(paths(pack.id)).toEqual(['a.txt', 'b.txt', 'dir/c.txt']);
				expect(C.readOverrideText(pack.id, 'a.txt').content).toBe('A');
				expect(revision(pack.id)).toBe(before);
			};
			const edit = {
				path: 'a.txt',
				original: 'a.txt',
				baseHash: hashOf(pack.id, 'a.txt'),
				content: 'A!'
			};
			await refuse(
				{ moves: [{ from: 'b.txt', to: 'dir/c.txt' }], deletes: [], writes: [edit] },
				'dir/c.txt: already exists'
			);
			await refuse(
				{ moves: [{ from: 'b.txt', to: 'dir' }], deletes: [], writes: [edit] },
				'dir: is a folder'
			);
			await refuse(
				{ moves: [{ from: 'b.txt', to: 'a.txt/x' }], deletes: [], writes: [] },
				'a.txt: is a file'
			);
			await refuse(
				{ moves: [{ from: 'nope.txt', to: 'x.txt' }], deletes: [], writes: [edit] },
				'nope.txt: not found'
			);
			await refuse({ moves: [], deletes: ['nope.txt'], writes: [edit] }, 'nope.txt: not found');
			await refuse(
				{ moves: [{ from: 'b.txt', to: '../x.txt' }], deletes: [], writes: [edit] },
				'not allowed'
			);
			await refuse(
				{
					moves: [
						{ from: 'b.txt', to: 'x.txt' },
						{ from: 'a.txt', to: 'x.txt' }
					],
					deletes: [],
					writes: []
				},
				'x.txt: already exists'
			);
			await refuse(
				{ moves: [{ from: 'b.txt', to: 'x.txt' }], deletes: ['b.txt'], writes: [] },
				'b.txt: is moved and deleted'
			);
			await refuse(
				{ moves: [], deletes: [], writes: [{ ...edit, baseHash: 'f'.repeat(40) }] },
				'a.txt: This file changed since you opened it'
			);
			await refuse(
				{ moves: [], deletes: ['a.txt'], writes: [edit] },
				'a.txt: This file changed since you opened it'
			);
			await refuse(
				{ moves: [{ from: 'a.txt', to: 'x.txt' }], deletes: [], writes: [edit] },
				'a.txt: does not go where it was moved to'
			);
			await refuse(
				{ moves: [], deletes: [], writes: [{ path: 'b.txt', content: 'new' }, edit] },
				'b.txt: already exists'
			);
			await refuse(
				{ moves: [], deletes: [], writes: [{ path: 'new.jar', content: 'x' }, edit] },
				'new.jar: This file type cannot be edited'
			);
			await refuse(
				{
					moves: [],
					deletes: [],
					writes: [{ path: 'new.txt', content: 'x'.repeat(2 * 1024 * 1024 + 1) }, edit]
				},
				'too large'
			);
			await refuse({ moves: [], deletes: [], writes: [edit, edit] }, 'a.txt: is in the list twice');
			await refuse(
				{ moves: [], deletes: [], writes: [{ path: 'a.txt', content: 'x' }] },
				'a.txt: already exists'
			);
		});

		it('asks about every path a move or a write touches, and stops at the first refusal', async () => {
			const pack = await make();
			await put(pack.id, { 'a.txt': 'A', 'b.txt': 'B' });
			const asked: string[] = [];
			await C.applyOverrideChanges(
				pack.id,
				{
					moves: [{ from: 'a.txt', to: 'x/a.txt' }],
					deletes: ['b.txt'],
					writes: [{ path: 'new.txt', content: 'n' }]
				},
				(path) => asked.push(path)
			);
			// a delete takes nothing in, so it is not asked about
			expect(asked.sort()).toEqual(['a.txt', 'new.txt', 'x/a.txt']);

			const before = paths(pack.id);
			await expect(
				C.applyOverrideChanges(
					pack.id,
					{ moves: [{ from: 'x/a.txt', to: 'run.sh' }], deletes: [], writes: [] },
					(path) => {
						if (path === 'run.sh') throw new Error('Only the owner may add or change run.sh');
					}
				)
			).rejects.toThrow('Only the owner');
			expect(paths(pack.id)).toEqual(before);
		});

		it('adds no revision when nothing changes', async () => {
			const pack = await make();
			await put(pack.id, { 'a.txt': 'A' });
			const before = revision(pack.id);
			const hash = hashOf(pack.id, 'a.txt');
			const same = await C.applyOverrideChanges(pack.id, {
				moves: [{ from: 'a.txt', to: 'a.txt' }],
				deletes: [],
				writes: [{ path: 'a.txt', original: 'a.txt', baseHash: hash, content: 'A' }]
			});
			expect(same).toEqual({ changed: 0, hashes: { 'a.txt': hash } });
			expect((await C.applyOverrideChanges(pack.id, none)).changed).toBe(0);
			expect(revision(pack.id)).toBe(before);
		});
	});

	it('lists the chosen files for a zip, folders kept, and refuses a missing or empty choice', async () => {
		const pack = await make();
		await put(pack.id, { 'config/sodium/a.json': 'x', 'config/b.toml': 'x', 'options.txt': 'x' });
		const { filename, entries } = C.exportOverridesZip(pack.id, [
			'config',
			'config/b.toml',
			'options.txt'
		]);
		expect(filename).toBe('My-pack-configs.zip');
		expect(entries.map((e) => e.name).sort()).toEqual([
			'config/b.toml',
			'config/sodium/a.json',
			'options.txt'
		]);
		expect(() => C.exportOverridesZip(pack.id, ['nope'])).toThrow(
			'nothing to download in overrides/nope'
		);
		expect(() => C.exportOverridesZip(pack.id, [])).toThrow('Choose');
	});
});

describe('the three config folders', () => {
	const files = (packId: number) => PC.listOverrides(packId).map((f) => f.path);

	it('moves files between the folders', async () => {
		const pack = await make();
		await saveOne(pack.id, 'overrides/config/a.toml', enc('a'));
		await PC.applyOverrideChanges(pack.id, {
			moves: [{ from: 'overrides/config/a.toml', to: 'server-overrides/config/a.toml' }],
			deletes: [],
			writes: []
		});
		expect(files(pack.id)).toEqual(['server-overrides/config/a.toml']);
	});

	it('never moves or deletes a folder itself, and keeps files inside the three', async () => {
		const pack = await make();
		await saveOne(pack.id, 'overrides/a.txt', enc('a'));
		const refused = (changes: Partial<Changes>) =>
			expect(PC.applyOverrideChanges(pack.id, { moves: [], deletes: [], writes: [], ...changes }))
				.rejects;
		await refused({ deletes: ['overrides'] }).toThrow('overrides is always there');
		await refused({ moves: [{ from: 'overrides', to: 'server-overrides/x' }] }).toThrow(
			'always there'
		);
		await refused({ moves: [{ from: 'overrides/a.txt', to: 'a.txt' }] }).toThrow(
			'Config files go in'
		);
		await refused({ writes: [{ path: 'notes.txt', content: 'x' }] }).toThrow('Config files go in');
		await expect(saveOne(pack.id, 'notes.txt', enc('x'))).rejects.toThrow('is not inside');
		expect(() => PC.readOverrideText(pack.id, 'modrinth.index.json')).toThrow('is not inside');
		expect(files(pack.id)).toEqual(['overrides/a.txt']);
	});

	it('keeps code to the owner in every folder', async () => {
		const pack = await make();
		const member = { id: 2, role: 'user' } as const;
		for (const side of ['overrides', 'server-overrides', 'client-overrides'])
			await expect(
				PC.applyOverrideChanges(
					pack.id,
					{ moves: [], deletes: [], writes: [{ path: `${side}/user_jvm_args.txt`, content: '' }] },
					(path) => assertMayWriteCode(member, path)
				)
			).rejects.toThrow('Only the owner');
	});
});
