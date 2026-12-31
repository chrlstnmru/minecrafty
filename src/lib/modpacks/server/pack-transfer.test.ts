import { beforeEach, describe, expect, it, vi } from 'vitest';

type Version = {
	id: string;
	project_id: string;
	version_number: string;
	date_published: string;
	game_versions: string[];
	loaders: string[];
	version_type: 'release' | 'beta' | 'alpha';
	files: {
		filename: string;
		url: string;
		size: number;
		primary: boolean;
		hashes: { sha1: string; sha512: string };
	}[];
	dependencies: { project_id: string | null; version_id: string | null; dependency_type: string }[];
};

const fake = vi.hoisted(() => ({ versions: [] as Record<string, unknown>[] }));

const version = (
	project: string,
	number: string,
	mc: string[],
	deps: Version['dependencies'] = []
): Version => ({
	id: `${project}-${number}`,
	project_id: project,
	version_number: number,
	date_published: '2026-01-01T00:00:00Z',
	game_versions: mc,
	loaders: ['fabric'],
	version_type: 'release',
	files: [
		{
			filename: `${project}-${number}.jar`,
			url: `https://cdn.modrinth.com/data/${project}/${number}.jar`,
			size: 100,
			primary: true,
			hashes: { sha1: `sha1-${project}-${number}`, sha512: `sha512-${project}-${number}` }
		}
	],
	dependencies: deps
});

const resourcePack = (project: string, number: string, mc: string[]): Version => {
	const v = version(project, number, mc);
	v.loaders = ['minecraft'];
	v.files[0]!.filename = `${project}-${number}.zip`;
	return v;
};

vi.mock('#lib/server/loaders.js', async (original) => ({
	...(await original<typeof import('#lib/server/loaders.js')>()),
	isKnownVersion: async () => true,
	latestBuild: async (_loader: string, mc: string) => `build-${mc}`
}));

vi.mock('#lib/server/modrinth.js', () => ({
	listVersions: async (project: string, _loaders: string[], mc?: string) =>
		(fake.versions as Version[])
			.filter((v) => v.project_id === project && (!mc || v.game_versions.includes(mc)))
			.toSorted((a, b) => b.version_number.localeCompare(a.version_number)),
	getVersion: async (id: string) => (fake.versions as Version[]).find((v) => v.id === id)!,
	getProjects: async (ids: string[]) =>
		ids.map((id) => ({
			id,
			title: id.toUpperCase(),
			icon_url: null,
			client_side: id === 'clientmod' ? 'required' : 'optional',
			server_side: id === 'clientmod' ? 'unsupported' : 'required'
		})),
	versionsByHashes: async (hashes: string[]) =>
		Object.fromEntries(
			(fake.versions as Version[])
				.filter((v) => hashes.includes(v.files[0].hashes.sha512))
				.map((v) => [v.files[0].hashes.sha512, v])
		)
}));

const { db } = await import('#lib/server/db/index.js');
const { localPackFiles, localPacks } = await import('#lib/server/db/schema.js');
const { Zip } = await import('#lib/server/zip.js');
const P = await import('./local-packs');
const { readMrpack } = await import('./mrpack');
const PC = await import('./pack-configs');
const T = await import('./pack-transfer');

const enc = (text: string) => new TextEncoder().encode(text);
const saveOne = (packId: number, rel: string, bytes: Uint8Array) =>
	PC.saveOverrides(packId, [{ rel, bytes }]);

beforeEach(() => {
	db.delete(localPacks).run();
	fake.versions.length = 0;
	fake.versions.push(
		version(
			'sodium',
			'2.0',
			['1.21.1'],
			[{ project_id: 'fabric-api', version_id: null, dependency_type: 'required' }]
		),
		version('fabric-api', '9.0', ['1.21.1']),
		version('clientmod', '1.0', ['1.21.1']),
		resourcePack('fresh', '2.0', ['1.21.1'])
	);
});

const make = () => P.createPack({ name: 'My pack', loader: 'fabric', mcVersion: '1.21.1' });

describe('the .mrpack', () => {
	it('builds a Modrinth index with the loader, hashes, sides and the revision as its version', async () => {
		const pack = await make();
		await P.addMod(pack.id, 'clientmod');
		const index = T.buildIndex(pack.id);
		expect(index).toMatchObject({
			formatVersion: 1,
			game: 'minecraft',
			name: 'My pack',
			versionId: '2',
			dependencies: { minecraft: '1.21.1', 'fabric-loader': 'build-1.21.1' }
		});
		expect(index.files[0]).toMatchObject({
			path: 'mods/clientmod-1.0.jar',
			hashes: { sha1: 'sha1-clientmod-1.0', sha512: 'sha512-clientmod-1.0' },
			env: { client: 'required', server: 'unsupported' },
			downloads: ['https://cdn.modrinth.com/data/clientmod/1.0.jar']
		});
	});

	it('includes client resource packs as client-only and leaves the server pack out of the index', async () => {
		const pack = await make();
		await P.addResourcePack(pack.id, 'fresh');
		await P.setServerPack(pack.id, 'fresh');
		expect(T.buildIndex(pack.id).files).toEqual([
			expect.objectContaining({
				path: 'resourcepacks/fresh-2.0.zip',
				env: { client: 'required', server: 'unsupported' }
			})
		]);
	});

	it('round-trips: an export reads as a valid pack, and importing it gives the same pack back', async () => {
		const pack = await make();
		await P.addMod(pack.id, 'sodium');
		await saveOne(pack.id, 'overrides/config/a.toml', enc('x=1'));
		const { bytes, filename } = await T.exportBytes(pack.id);
		expect(filename).toMatch(/^My-pack-\d+\.mrpack$/);

		const zip = new Zip(bytes);
		expect(readMrpack(bytes).files).toHaveLength(2);
		expect(zip.entries.map((e) => e.name)).toContain('overrides/config/a.toml');

		const copy = await T.importMrpack(bytes);
		const imported = P.getPack(copy.id);
		expect(imported).toMatchObject({
			name: 'My pack',
			loader: 'fabric',
			mcVersion: '1.21.1',
			loaderVersion: 'build-1.21.1'
		});
		expect(imported.files.map((f) => [f.path, f.projectId, f.versionNumber]).sort()).toEqual([
			['mods/fabric-api-9.0.jar', 'fabric-api', '9.0'],
			['mods/sodium-2.0.jar', 'sodium', '2.0']
		]);
		expect(PC.listOverrides(copy.id)).toEqual([{ path: 'overrides/config/a.toml', size: 3 }]);
	});

	it('keeps a file Modrinth does not know, and refuses a pack with no mod loader or a broken one', async () => {
		const pack = await make();
		db.insert(localPackFiles)
			.values({
				packId: pack.id,
				title: 'custom.jar',
				path: 'mods/custom.jar',
				downloads: JSON.stringify(['https://github.com/x/y/custom.jar']),
				sha512: 'unknown-hash'
			})
			.run();
		const { bytes } = await T.exportBytes(pack.id);
		const copy = await T.importMrpack(bytes, 'Renamed');
		expect(P.getPack(copy.id)).toMatchObject({ name: 'Renamed' });
		expect(P.listFiles(copy.id)[0]).toMatchObject({
			projectId: null,
			title: 'custom.jar',
			path: 'mods/custom.jar'
		});
		await expect(T.importMrpack(new Uint8Array([1, 2, 3]))).rejects.toThrow('zip');
		expect(db.select().from(localPacks).all()).toHaveLength(2);
	});

	it('takes from anyone but the owner only files Modrinth knows, and no code in the config files', async () => {
		const pack = await make();
		await P.addMod(pack.id, 'sodium');
		await saveOne(pack.id, 'overrides/config/a.toml', enc('x=1'));
		const vetted = (await T.exportBytes(pack.id)).bytes;
		const before = db.select().from(localPacks).all().length;

		await saveOne(pack.id, 'overrides/mods/evil.jar', enc('jar'));
		await expect(
			T.importMrpack((await T.exportBytes(pack.id)).bytes, undefined, { vettedOnly: true })
		).rejects.toThrow(/code in its config files, such as overrides\/mods\/evil\.jar/);
		await PC.applyOverrideChanges(pack.id, {
			moves: [],
			deletes: ['overrides/mods/evil.jar'],
			writes: []
		});

		db.insert(localPackFiles)
			.values({
				packId: pack.id,
				title: 'custom.jar',
				path: 'mods/custom.jar',
				downloads: JSON.stringify(['https://github.com/x/y/custom.jar']),
				sha512: 'unknown-hash'
			})
			.run();
		await expect(
			T.importMrpack((await T.exportBytes(pack.id)).bytes, undefined, { vettedOnly: true })
		).rejects.toThrow(/Modrinth does not know, such as mods\/custom\.jar/);
		expect(db.select().from(localPacks).all()).toHaveLength(before);

		const copy = await T.importMrpack(vetted, undefined, { vettedOnly: true });
		expect(P.getPack(copy.id).files.every((f) => f.projectId)).toBe(true);
	});
});

describe('the three config folders in .mrpack', () => {
	const files = (packId: number) => PC.listOverrides(packId).map((f) => f.path);

	async function serverGets(packId: number) {
		const mrpack = readMrpack((await T.exportBytes(packId)).bytes);
		return Object.fromEntries(
			[...mrpack.overrides].map(([path, entry]) => [
				path,
				new TextDecoder().decode(mrpack.read(entry))
			])
		);
	}

	it('keeps a file in each folder, exports all three, and an import keeps them apart', async () => {
		const pack = await make();
		await PC.saveOverrides(pack.id, [
			{ rel: 'overrides/config/a.toml', bytes: enc('both') },
			{ rel: 'server-overrides/config/a.toml', bytes: enc('server') },
			{ rel: 'client-overrides/options.txt', bytes: enc('client') }
		]);
		expect(files(pack.id)).toEqual([
			'client-overrides/options.txt',
			'overrides/config/a.toml',
			'server-overrides/config/a.toml'
		]);
		const zip = new Zip((await T.exportBytes(pack.id)).bytes);
		expect(zip.entries.map((e) => e.name)).toEqual(
			expect.arrayContaining([
				'overrides/config/a.toml',
				'server-overrides/config/a.toml',
				'client-overrides/options.txt'
			])
		);
		const copy = await T.importMrpack((await T.exportBytes(pack.id)).bytes);
		expect(files(copy.id)).toEqual(files(pack.id));
	});

	it('gives a server overrides with server-overrides on top, and never client-overrides', async () => {
		const pack = await make();
		await PC.saveOverrides(pack.id, [
			{ rel: 'overrides/config/a.toml', bytes: enc('both') },
			{ rel: 'overrides/config/b.toml', bytes: enc('b') },
			{ rel: 'server-overrides/config/a.toml', bytes: enc('server') },
			{ rel: 'client-overrides/options.txt', bytes: enc('client') }
		]);
		expect(await serverGets(pack.id)).toEqual({ 'config/a.toml': 'server', 'config/b.toml': 'b' });

		// a change only players see leaves what a server gets as it was
		const before = await serverGets(pack.id);
		await saveOne(pack.id, 'client-overrides/options.txt', enc('changed'));
		expect(await serverGets(pack.id)).toEqual(before);
	});
});

describe('CurseForge .zip export', () => {
	it('exports a CurseForge manifest .zip when the pack contains a CurseForge file', async () => {
		const pack = await make();
		db.insert(localPackFiles)
			.values({
				packId: pack.id,
				source: 'curseforge',
				projectId: '238222',
				versionId: '5000000',
				versionNumber: '19.0.0',
				title: 'JEI',
				path: 'mods/jei.jar',
				downloads: JSON.stringify(['https://edge.forgecdn.net/files/5000000/jei.jar']),
				sha1: 'abc123'
			})
			.run();
		await saveOne(pack.id, 'overrides/config/jei.toml', enc('cheat = false'));

		const { filename, bytes } = await T.exportBytes(pack.id);
		expect(filename).toMatch(/^My-pack-\d+\.zip$/);
		const zip = new Zip(bytes);
		const manifestEntry = zip.find('manifest.json');
		expect(manifestEntry).toBeDefined();
		const manifest = JSON.parse(new TextDecoder().decode(zip.read(manifestEntry!))) as {
			minecraft: { version: string; modLoaders: { id: string; primary: boolean }[] };
			files: { projectID: number; fileID: number; required: boolean }[];
		};
		expect(manifest.minecraft.version).toBe('1.21.1');
		expect(manifest.files).toEqual([{ projectID: 238222, fileID: 5000000, required: true }]);
		expect(zip.entries.map((e) => e.name)).toContain('overrides/config/jei.toml');
	});
});
