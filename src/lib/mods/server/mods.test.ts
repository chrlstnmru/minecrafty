import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { db } from '#lib/server/db/index.js';
import { installedMods } from '#lib/server/db/schema.js';
import { serverDir } from '#lib/server/instances.js';
import { makeInstance } from '#test/instance.js';

const modrinth = vi.hoisted(() => ({
	projects: {} as Record<string, { title: string; client_side: string; server_side: string }>,
	latest: {} as Record<string, { id: string; version_number: string; version_type: string }>,
	latestLoaders: [] as string[]
}));

vi.mock('#lib/server/modrinth.js', async (original) => ({
	...(await original<typeof import('#lib/server/modrinth.js')>()),
	getProjects: async (ids: string[]) =>
		ids
			.filter((id) => modrinth.projects[id])
			.map((id) => ({ id, icon_url: null, ...modrinth.projects[id] })),
	latestVersions: async (hashes: string[], loaders: string[]) => {
		modrinth.latestLoaders = loaders;
		return Object.fromEntries(
			hashes.filter((h) => modrinth.latest[h]).map((h) => [h, modrinth.latest[h]])
		);
	}
}));

const {
	backfillSides,
	checkUpdates,
	listInstalled,
	listLocal,
	modSupport,
	removeLocal,
	setEnabled,
	setLocalEnabled
} = await import('./mods');

describe('modSupport', () => {
	it('knows which loaders run mods', () => {
		for (const loader of ['fabric', 'quilt', 'forge', 'neoforge', 'paper', 'purpur'])
			expect(modSupport(loader).supported).toBe(true);
		expect(modSupport('vanilla').supported).toBe(false);
		expect(modSupport('vanilla').loaders).toEqual([]);
	});

	it('lets Quilt run Fabric mods and Purpur run Paper-family plugins', () => {
		expect(modSupport('quilt').loaders).toEqual(['quilt', 'fabric']);
		expect(modSupport('purpur').loaders).toEqual(['purpur', 'paper', 'spigot', 'bukkit']);
		expect(modSupport('fabric').loaders).toEqual(['fabric']);
	});

	it('calls Paper-family jars plugins and puts them in plugins/', () => {
		expect(modSupport('paper')).toMatchObject({ noun: 'plugin', folder: 'plugins' });
		expect(modSupport('purpur')).toMatchObject({ noun: 'plugin', folder: 'plugins' });
		expect(modSupport('forge')).toMatchObject({ noun: 'mod', folder: 'mods' });
	});
});

describe('setEnabled', () => {
	let id: number;
	let modId: number;
	let root: string;

	beforeEach(() => {
		id = makeInstance({ loader: 'fabric' }).id;
		root = serverDir(id);
		mkdirSync(join(root, 'mods'), { recursive: true });
		writeFileSync(join(root, 'mods', 'sodium.jar'), 'jar');
		modId = db
			.insert(installedMods)
			.values({
				instanceId: id,
				source: 'modrinth',
				projectId: 'AANobbMI',
				versionId: 'v1',
				title: 'Sodium',
				versionNumber: '1.0',
				file: 'mods/sodium.jar'
			})
			.returning({ id: installedMods.id })
			.get().id;
	});

	it('renames the jar so the loader skips it, and back again', () => {
		setEnabled(id, modId, false);
		expect(existsSync(join(root, 'mods', 'sodium.jar'))).toBe(false);
		expect(existsSync(join(root, 'mods', 'sodium.jar.disabled'))).toBe(true);
		expect(listInstalled(id)[0]).toMatchObject({
			file: 'mods/sodium.jar.disabled',
			enabled: false
		});

		setEnabled(id, modId, true);
		expect(existsSync(join(root, 'mods', 'sodium.jar'))).toBe(true);
		expect(listInstalled(id)[0]).toMatchObject({ file: 'mods/sodium.jar', enabled: true });
	});

	it('does nothing when the mod is already in that state', () => {
		setEnabled(id, modId, true);
		expect(listInstalled(id)[0].file).toBe('mods/sodium.jar');
	});

	it('refuses to overwrite a file that is in the way', () => {
		writeFileSync(join(root, 'mods', 'sodium.jar.disabled'), 'other');
		expect(() => setEnabled(id, modId, false)).toThrow(/already exists/);
	});

	it('reports a jar that was deleted by hand', () => {
		rmSync(join(root, 'mods', 'sodium.jar'));
		expect(() => setEnabled(id, modId, false)).toThrow(/missing/);
	});

	it('leaves other instances alone', () => {
		const other = makeInstance({ loader: 'fabric' }).id;
		expect(() => setEnabled(other, modId, false)).toThrow(/Not installed/);
		expect(existsSync(join(root, 'mods', 'sodium.jar'))).toBe(true);
	});
});

describe('backfillSides', () => {
	let id: number;
	const add = (
		projectId: string,
		title: string,
		filename: string,
		sides: [string | null, string | null]
	) => {
		const root = serverDir(id);
		mkdirSync(join(root, 'mods'), { recursive: true });
		writeFileSync(join(root, 'mods', filename), 'jar');
		db.insert(installedMods)
			.values({
				instanceId: id,
				source: 'modrinth',
				projectId,
				versionId: 'v',
				title,
				versionNumber: '1',
				file: `mods/${filename}`,
				clientSide: sides[0],
				serverSide: sides[1]
			})
			.run();
	};

	beforeEach(() => {
		id = makeInstance({ loader: 'fabric' }).id;
		modrinth.projects = {
			SODIUM: { title: 'Sodium', client_side: 'required', server_side: 'unsupported' },
			LITHIUM: { title: 'Lithium', client_side: 'optional', server_side: 'required' }
		};
	});

	it('fills in where mods run for rows recorded without it', async () => {
		add('SODIUM', 'Sodium', 'sodium.jar', [null, null]);
		add('LITHIUM', 'Lithium', 'lithium.jar', ['optional', 'required']);
		expect(await backfillSides(id)).toBe(1);
		const sodium = listInstalled(id).find((m) => m.projectId === 'SODIUM')!;
		expect(sodium).toMatchObject({ clientSide: 'required', serverSide: 'unsupported' });
	});

	it('does nothing when every row already knows', async () => {
		add('LITHIUM', 'Lithium', 'lithium.jar', ['optional', 'required']);
		expect(await backfillSides(id)).toBe(0);
	});
});

describe('checkUpdates', () => {
	it('checks by target loaders and only offers newer stable releases', async () => {
		const { id } = makeInstance({ loader: 'quilt' });
		const rows = [
			{ projectId: 'A', versionId: 'a1', hash: 'h-a', file: 'mods/a.jar' },
			{ projectId: 'B', versionId: 'b1', hash: 'h-b', file: 'mods/b.jar' },
			{ projectId: 'C', versionId: 'c1', hash: 'h-c', file: 'mods/c.jar' }
		].map((m) =>
			db
				.insert(installedMods)
				.values({
					instanceId: id,
					source: 'modrinth',
					title: m.projectId,
					versionNumber: '1.0',
					...m
				})
				.returning({ id: installedMods.id })
				.get()
		);
		modrinth.latest = {
			'h-a': { id: 'a2', version_number: '2.0', version_type: 'release' },
			'h-b': { id: 'b2', version_number: '2.0-beta', version_type: 'beta' },
			'h-c': { id: 'c1', version_number: '1.0', version_type: 'release' }
		};

		expect(await checkUpdates(id)).toEqual([
			{ modId: rows[0].id, versionId: 'a2', versionNumber: '2.0' }
		]);
		expect(modrinth.latestLoaders).toEqual(['quilt', 'fabric']);
	});
});

describe('local jars', () => {
	let id: number;
	let root: string;

	beforeEach(() => {
		id = makeInstance({ loader: 'fabric' }).id;
		root = serverDir(id);
		mkdirSync(join(root, 'mods', 'nested'), { recursive: true });
		for (const name of ['sodium.jar', 'journeymap.jar', 'zoom.jar.disabled', 'notes.txt'])
			writeFileSync(join(root, 'mods', name), 'x');
		writeFileSync(join(root, 'mods', 'nested', 'deep.jar'), 'x');
		db.insert(installedMods)
			.values({
				instanceId: id,
				source: 'modrinth',
				projectId: 'AANobbMI',
				versionId: 'v1',
				title: 'Sodium',
				versionNumber: '1.0',
				file: 'mods/sodium.jar'
			})
			.run();
	});

	it('lists the jars the panel did not install, on or off, in the folder itself', () => {
		expect(listLocal(id)).toEqual([
			{ file: 'mods/journeymap.jar', name: 'journeymap', enabled: true },
			{ file: 'mods/zoom.jar.disabled', name: 'zoom', enabled: false }
		]);
	});

	it('does not count a tracked mod that was turned off as local', () => {
		setEnabled(id, listInstalled(id)[0]!.id, false);
		expect(listLocal(id).map((m) => m.name)).toEqual(['journeymap', 'zoom']);
	});

	it('looks in plugins/ on a plugin server, and copes with no folder', () => {
		const paper = makeInstance({ loader: 'paper' }).id;
		expect(listLocal(paper)).toEqual([]);
		mkdirSync(join(serverDir(paper), 'plugins'), { recursive: true });
		writeFileSync(join(serverDir(paper), 'plugins', 'luckperms.jar'), 'x');
		expect(listLocal(paper)).toEqual([
			{ file: 'plugins/luckperms.jar', name: 'luckperms', enabled: true }
		]);
	});

	it('turns a local jar off and on by renaming it', () => {
		setLocalEnabled(id, 'mods/journeymap.jar', false);
		expect(existsSync(join(root, 'mods', 'journeymap.jar.disabled'))).toBe(true);
		setLocalEnabled(id, 'mods/journeymap.jar.disabled', true);
		expect(existsSync(join(root, 'mods', 'journeymap.jar'))).toBe(true);
	});

	it('removes a local jar', () => {
		removeLocal(id, 'mods/zoom.jar.disabled');
		expect(existsSync(join(root, 'mods', 'zoom.jar.disabled'))).toBe(false);
	});

	it('refuses anything that is not an untracked jar in the folder', () => {
		for (const file of [
			'mods/sodium.jar',
			'mods/notes.txt',
			'mods/nested/deep.jar',
			'mods/../server.properties',
			'server.properties'
		]) {
			expect(() => removeLocal(id, file)).toThrow(/not an untracked jar/);
			expect(() => setLocalEnabled(id, file, false)).toThrow(/not an untracked jar/);
		}
		expect(existsSync(join(root, 'mods', 'sodium.jar'))).toBe(true);
	});
});

describe('backfillSides', () => {
	let id: number;
	const add = (
		projectId: string,
		title: string,
		filename: string,
		sides: [string | null, string | null]
	) => {
		const root = serverDir(id);
		mkdirSync(join(root, 'mods'), { recursive: true });
		writeFileSync(join(root, 'mods', filename), 'jar');
		db.insert(installedMods)
			.values({
				instanceId: id,
				source: 'modrinth',
				projectId,
				versionId: 'v',
				title,
				versionNumber: '1',
				file: `mods/${filename}`,
				clientSide: sides[0],
				serverSide: sides[1]
			})
			.run();
	};

	beforeEach(() => {
		id = makeInstance({ loader: 'fabric' }).id;
		modrinth.projects = {
			SODIUM: { title: 'Sodium', client_side: 'required', server_side: 'unsupported' },
			LITHIUM: { title: 'Lithium', client_side: 'optional', server_side: 'required' }
		};
	});

	it('fills in where mods run for rows recorded without it', async () => {
		add('SODIUM', 'Sodium', 'sodium.jar', [null, null]);
		add('LITHIUM', 'Lithium', 'lithium.jar', ['optional', 'required']);
		expect(await backfillSides(id)).toBe(1);
		const sodium = listInstalled(id).find((m) => m.projectId === 'SODIUM')!;
		expect(sodium).toMatchObject({ clientSide: 'required', serverSide: 'unsupported' });
	});

	it('does nothing when every row already knows', async () => {
		add('LITHIUM', 'Lithium', 'lithium.jar', ['optional', 'required']);
		expect(await backfillSides(id)).toBe(0);
	});
});

describe('checkUpdates', () => {
	it('checks by target loaders and only offers newer stable releases', async () => {
		const { id } = makeInstance({ loader: 'quilt' });
		const rows = [
			{ projectId: 'A', versionId: 'a1', hash: 'h-a', file: 'mods/a.jar' },
			{ projectId: 'B', versionId: 'b1', hash: 'h-b', file: 'mods/b.jar' },
			{ projectId: 'C', versionId: 'c1', hash: 'h-c', file: 'mods/c.jar' }
		].map((m) =>
			db
				.insert(installedMods)
				.values({
					instanceId: id,
					source: 'modrinth',
					title: m.projectId,
					versionNumber: '1.0',
					...m
				})
				.returning({ id: installedMods.id })
				.get()
		);
		modrinth.latest = {
			'h-a': { id: 'a2', version_number: '2.0', version_type: 'release' },
			'h-b': { id: 'b2', version_number: '2.0-beta', version_type: 'beta' },
			'h-c': { id: 'c1', version_number: '1.0', version_type: 'release' }
		};

		expect(await checkUpdates(id)).toEqual([
			{ modId: rows[0].id, versionId: 'a2', versionNumber: '2.0' }
		]);
		expect(modrinth.latestLoaders).toEqual(['quilt', 'fabric']);
	});
});
