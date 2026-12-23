import { eq } from 'drizzle-orm';
import { existsSync, readdirSync } from 'node:fs';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { isResourcePack } from '#lib/modpacks/pack-files.js';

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

const fake = vi.hoisted(() => {
	const versions: Record<string, unknown>[] = [];
	return { versions, mcs: ['1.20.1', '1.21.1'] };
});

const version = (
	project: string,
	number: string,
	mc: string[],
	deps: Version['dependencies'] = [],
	type: Version['version_type'] = 'release'
): Version => ({
	id: `${project}-${number}`,
	project_id: project,
	version_number: number,
	date_published: '2026-01-01T00:00:00Z',
	game_versions: mc,
	loaders: ['fabric'],
	version_type: type,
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

vi.mock('#lib/server/loaders.js', async (original) => ({
	...(await original<typeof import('#lib/server/loaders.js')>()),
	isKnownVersion: async (_loader: string, mc: string) => fake.mcs.includes(mc),
	latestBuild: async (_loader: string, mc: string) => `build-${mc}`,
	loaderBuilds: async (_loader: string, mc: string) => [`build-${mc}`, `older-${mc}`]
}));

const searches = vi.hoisted(() => [] as Record<string, unknown>[]);
const lookups = vi.hoisted(() => ({ versionLists: 0, loaders: {} as Record<string, string[]> }));

vi.mock('#lib/server/modrinth.js', () => ({
	searchProjects: async (opts: Record<string, unknown>) => {
		searches.push(opts);
		return { hits: [], total_hits: 0 };
	},
	listVersions: async (project: string, loaders: string[], mc?: string) => {
		lookups.versionLists++;
		lookups.loaders[project] = loaders;
		return (fake.versions as Version[])
			.filter((v) => v.project_id === project && (!mc || v.game_versions.includes(mc)))
			.toSorted((a, b) => b.version_number.localeCompare(a.version_number));
	},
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
const P = await import('./local-packs');
const { listOverrides, saveOverrides } = await import('./pack-configs');

beforeEach(() => {
	db.delete(localPacks).run();
	fake.versions.length = 0;
	fake.versions.push(
		version(
			'sodium',
			'2.0',
			['1.21.1'],
			[
				{ project_id: 'fabric-api', version_id: null, dependency_type: 'required' },
				{ project_id: 'optional-thing', version_id: null, dependency_type: 'optional' },
				{ project_id: 'no-version', version_id: null, dependency_type: 'required' }
			]
		),
		version('sodium', '1.0', ['1.20.1', '1.21.1']),
		version('sodium', '3.0-beta', ['1.21.1'], [], 'beta'),
		version('fabric-api', '9.0', ['1.20.1', '1.21.1']),
		version('lithium', '1.0', ['1.21.1']),
		version('clientmod', '1.0', ['1.21.1']),
		resourcePack('fresh', '2.0', ['1.21.1']),
		resourcePack('fresh', '1.0', ['1.20.1', '1.21.1']),
		resourcePack('newonly', '1.0', ['1.21.1'])
	);
});

const resourcePack = (project: string, number: string, mc: string[]): Version => {
	const v = version(project, number, mc);
	v.loaders = ['minecraft'];
	v.files[0]!.filename = `${project}-${number}.zip`;
	return v;
};

const make = (mc = '1.21.1') => P.createPack({ name: 'My pack', loader: 'fabric', mcVersion: mc });

describe('createPack', () => {
	it('pins the loader build and starts at revision 1', async () => {
		const pack = await make();
		expect(pack).toMatchObject({
			name: 'My pack',
			loader: 'fabric',
			loaderVersion: 'build-1.21.1',
			mcVersion: '1.21.1',
			revision: 1
		});
	});

	it('refuses a loader the builder does not make, an unknown version and an empty name', async () => {
		await expect(
			P.createPack({ name: 'x', loader: 'paper' as never, mcVersion: '1.21.1' })
		).rejects.toThrow('fabric, quilt');
		await expect(make('9.9.9')).rejects.toThrow('no Minecraft 9.9.9');
		await expect(
			P.createPack({ name: '  ', loader: 'fabric', mcVersion: '1.21.1' })
		).rejects.toThrow('name');
	});
});

describe('addMod', () => {
	it('adds the newest release with its required dependencies, pinned to hashes', async () => {
		const pack = await make();
		const result = await P.addMod(pack.id, 'sodium');
		expect(result.added.map((a) => a.title).sort()).toEqual(['FABRIC-API', 'SODIUM']);
		expect(result.skipped).toEqual(['NO-VERSION']);
		const files = P.listFiles(pack.id);
		const sodium = files.find((f) => f.projectId === 'sodium')!;
		expect(sodium).toMatchObject({
			versionNumber: '2.0',
			path: 'mods/sodium-2.0.jar',
			sha512: 'sha512-sodium-2.0',
			serverSide: 'required'
		});
		expect(files.find((f) => f.projectId === 'fabric-api')!.dependencyOf).toBe('sodium');
	});

	it('refuses a mod already in the pack and bumps the revision on each change', async () => {
		const pack = await make();
		await P.addMod(pack.id, 'lithium');
		await expect(P.addMod(pack.id, 'lithium')).rejects.toThrow('Already');
		expect(P.getPack(pack.id).revision).toBe(2);
	});

	it('takes a chosen version, only among those that run in the pack', async () => {
		const pack = await make();
		await P.addMod(pack.id, 'sodium', 'sodium-1.0');
		expect(P.listFiles(pack.id).find((f) => f.projectId === 'sodium')!.versionNumber).toBe('1.0');
		const other = await make();
		await expect(P.addMod(other.id, 'lithium', 'sodium-1.0')).rejects.toThrow('does not run');
	});

	it('fails when the mod has nothing for this version', async () => {
		const pack = await make('1.20.1');
		await expect(P.addMod(pack.id, 'lithium')).rejects.toThrow('No fabric version');
	});
});

describe('a Quilt pack', () => {
	const quilt = () => P.createPack({ name: 'Quilted', loader: 'quilt', mcVersion: '1.21.1' });
	const both = ['quilt', 'fabric'];

	it('searches for Quilt and Fabric mods', async () => {
		const pack = await quilt();
		await P.searchMods(pack.id, 'sodium', 10);
		expect(searches.at(-1)).toMatchObject({ loaders: both, plugins: false, mc: '1.21.1' });
	});

	it('resolves, lists and pins versions against both', async () => {
		const pack = await quilt();
		lookups.loaders = {};
		await P.addMod(pack.id, 'sodium', 'sodium-1.0');
		expect(lookups.loaders.sodium).toEqual(both);

		lookups.loaders = {};
		await P.listModVersions(pack.id, 'sodium');
		expect(lookups.loaders.sodium).toEqual(both);

		lookups.loaders = {};
		const sodium = P.listFiles(pack.id).find((f) => f.projectId === 'sodium')!;
		await P.setModVersion(pack.id, sodium.id, 'sodium-1.0');
		expect(lookups.loaders.sodium).toEqual(both);
	});
});

describe('removing and re-pinning', () => {
	it('removes a file and re-pins a mod to another compatible version', async () => {
		const pack = await make();
		await P.addMod(pack.id, 'sodium');
		const sodium = P.listFiles(pack.id).find((f) => f.projectId === 'sodium')!;
		await P.setModVersion(pack.id, sodium.id, 'sodium-1.0');
		expect(P.listFiles(pack.id).find((f) => f.id === sodium.id)).toMatchObject({
			versionNumber: '1.0',
			path: 'mods/sodium-1.0.jar'
		});
		await expect(P.setModVersion(pack.id, sodium.id, 'lithium-1.0')).rejects.toThrow(
			'does not run'
		);
		P.removeFile(pack.id, sodium.id);
		expect(P.listFiles(pack.id).some((f) => f.id === sodium.id)).toBe(false);
	});
});

describe('changing the Minecraft version', () => {
	it('lists what carries over and what has no version, without changing anything', async () => {
		const pack = await make();
		await P.addMod(pack.id, 'sodium');
		await P.addMod(pack.id, 'lithium');
		const preview = await P.previewVersionChange(pack.id, '1.20.1');
		expect(preview.compatible.map((c) => c.title).sort()).toEqual(['FABRIC-API', 'SODIUM']);
		expect(preview.incompatible.map((c) => c.title)).toEqual(['LITHIUM']);
		expect(P.getPack(pack.id).mcVersion).toBe('1.21.1');
	});

	it('asks Modrinth about each mod once, whether previewing or applying', async () => {
		const pack = await make();
		await P.addMod(pack.id, 'sodium');
		const mods = P.listFiles(pack.id).filter((f) => f.projectId).length;
		lookups.versionLists = 0;
		await P.previewVersionChange(pack.id, '1.20.1');
		expect(lookups.versionLists).toBe(mods);
		lookups.versionLists = 0;
		await P.applyVersionChange(pack.id, '1.20.1');
		expect(lookups.versionLists).toBe(mods);
	});

	it('only applies once nothing is incompatible, unless told to drop those', async () => {
		const pack = await make();
		await P.addMod(pack.id, 'sodium');
		await P.addMod(pack.id, 'lithium');
		await expect(P.applyVersionChange(pack.id, '1.20.1')).rejects.toThrow('remove them first');
		const result = await P.applyVersionChange(pack.id, '1.20.1', true);
		expect(result).toEqual({ updated: 2, removed: 1 });
		const after = P.getPack(pack.id);
		expect(after).toMatchObject({ mcVersion: '1.20.1', loaderVersion: 'build-1.20.1' });
		expect(after.files.find((f) => f.projectId === 'sodium')!.versionNumber).toBe('1.0');
		expect(after.files.some((f) => f.projectId === 'lithium')).toBe(false);
	});

	it('includes the server pack in the preview and refuses to drop an incompatible one unless confirmed', async () => {
		fake.versions.push({
			...version('rp-only-21', '1.0', ['1.21.1']),
			loaders: ['minecraft']
		});
		const pack = await make();
		await P.setServerPack(pack.id, 'rp-only-21');

		const preview = await P.previewVersionChange(pack.id, '1.20.1');
		expect(preview.serverPack).toEqual({ status: 'incompatible', title: 'RP-ONLY-21' });
		await expect(P.applyVersionChange(pack.id, '1.20.1')).rejects.toThrow(/server pack/i);
		expect(P.getPack(pack.id).serverPackProjectId).toBe('rp-only-21');

		await P.applyVersionChange(pack.id, '1.20.1', true);
		expect(P.getPack(pack.id)).toMatchObject({
			mcVersion: '1.20.1',
			serverPackProjectId: null
		});
	});
});

describe('searching mods', () => {
	it('includes client-only mods such as Sodium, for the loader and Minecraft version', async () => {
		const pack = await make();
		await P.searchMods(pack.id, 'sodium', 10);
		expect(searches.at(-1)).toMatchObject({
			query: 'sodium',
			loaders: ['fabric'],
			mc: '1.21.1'
		});
	});
});

describe('loader version', () => {
	it('offers the builds for the pack, pins one, and refuses one it does not have', async () => {
		const pack = await make();
		expect(await P.packLoaderBuilds(pack.id)).toEqual(['build-1.21.1', 'older-1.21.1']);
		const revision = P.getPack(pack.id).revision;
		await P.setLoaderVersion(pack.id, 'older-1.21.1');
		expect(P.getPack(pack.id)).toMatchObject({
			loaderVersion: 'older-1.21.1',
			revision: revision + 1
		});
		await expect(P.setLoaderVersion(pack.id, 'nope')).rejects.toThrow(
			'fabric has no build nope for Minecraft 1.21.1'
		);
	});
});

describe('duplicating and deleting', () => {
	it('copies the files and config, and delete removes the pack, its rows and its folder', async () => {
		const pack = await make();
		await P.addMod(pack.id, 'lithium');
		await saveOverrides(pack.id, [
			{ rel: 'overrides/config/a.toml', bytes: new TextEncoder().encode('x') }
		]);
		const copy = P.duplicatePack(pack.id);
		expect(copy).toMatchObject({ name: 'My pack copy', revision: 1 });
		expect(P.listFiles(copy.id)).toHaveLength(1);
		expect(listOverrides(copy.id)).toHaveLength(1);

		P.deletePack(copy.id);
		expect(
			db.select().from(localPackFiles).where(eq(localPackFiles.packId, copy.id)).all()
		).toEqual([]);
		expect(existsSync(P.packDir(copy.id))).toBe(false);
		expect(P.listPacks().map((p) => p.id)).toEqual([pack.id]);
	});
});

describe('the icon', () => {
	const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
	const jpg = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]);
	const webp = new Uint8Array([0x52, 0x49, 0x46, 0x46, 0, 0, 0, 0, 0x57, 0x45, 0x42, 0x50]);

	it('has none to begin with, and stores a PNG, JPEG or WebP, judged by its bytes', async () => {
		const pack = await make();
		expect(P.getPack(pack.id).iconUrl).toBeNull();
		for (const [bytes, type] of [
			[png, 'image/png'],
			[jpg, 'image/jpeg'],
			[webp, 'image/webp']
		] as const) {
			await P.saveIcon(pack.id, bytes);
			expect(P.iconFile(pack.id)).toMatchObject({ type });
		}
		expect(P.getPack(pack.id).iconUrl).toMatch(new RegExp(`^/modpacks/${pack.id}/icon\\?v=\\d+$`));
	});

	it('keeps one icon: a new one replaces the old, whatever its type', async () => {
		const pack = await make();
		await P.saveIcon(pack.id, jpg);
		await P.saveIcon(pack.id, png);
		expect(readdirSync(P.packDir(pack.id)).filter((f) => f.startsWith('icon.'))).toEqual([
			'icon.png'
		]);
	});

	it('refuses something that is not an image, however it was named, and one that is too large', async () => {
		const pack = await make();
		await expect(
			P.saveIcon(pack.id, new TextEncoder().encode('<svg onload=alert(1)>'))
		).rejects.toThrow('PNG, JPEG or WebP');
		await expect(
			P.saveIcon(pack.id, new Uint8Array(2 * 1024 * 1024 + 1).fill(0xff))
		).rejects.toThrow('too large');
		expect(P.iconFile(pack.id)).toBeNull();
	});

	it('counts as a change, and is copied with a duplicate and removed on request', async () => {
		const pack = await make();
		await P.saveIcon(pack.id, png);
		expect(P.getPack(pack.id).revision).toBe(2);
		const copy = P.duplicatePack(pack.id);
		expect(P.iconFile(copy.id)).toMatchObject({ type: 'image/png' });
		P.removeIcon(pack.id);
		expect(P.iconFile(pack.id)).toBeNull();
		expect(P.iconFile(copy.id)).not.toBeNull();
	});
});

describe('resource packs', () => {
	it('adds a client resource pack to resourcepacks/, for players only, looked up with no loader', async () => {
		const pack = await make();
		const result = await P.addResourcePack(pack.id, 'fresh');
		expect(result).toEqual({ title: 'FRESH', version: '2.0' });
		expect(lookups.loaders.fresh).toEqual([]);
		const file = P.listFiles(pack.id).find((f) => f.projectId === 'fresh')!;
		expect(file).toMatchObject({
			path: 'resourcepacks/fresh-2.0.zip',
			clientSide: 'required',
			serverSide: 'unsupported'
		});
		expect(isResourcePack(file)).toBe(true);
		await expect(P.addResourcePack(pack.id, 'fresh')).rejects.toThrow('Already in the pack');
	});

	it('pins a chosen version, and refuses one for another Minecraft version', async () => {
		const pack = await make('1.20.1');
		await expect(P.addResourcePack(pack.id, 'fresh', 'fresh-2.0')).rejects.toThrow(
			'not for Minecraft 1.20.1'
		);
		await P.addResourcePack(pack.id, 'fresh', 'fresh-1.0');
		const file = P.listFiles(pack.id).find((f) => f.projectId === 'fresh')!;
		expect(file.path).toBe('resourcepacks/fresh-1.0.zip');
	});

	it('re-pins a resource pack to another version in resourcepacks/', async () => {
		const pack = await make();
		await P.addResourcePack(pack.id, 'fresh');
		const file = P.listFiles(pack.id).find((f) => f.projectId === 'fresh')!;
		await P.setModVersion(pack.id, file.id, 'fresh-1.0');
		expect(P.listFiles(pack.id).find((f) => f.id === file.id)!.path).toBe(
			'resourcepacks/fresh-1.0.zip'
		);
	});

	it('carries resource packs and the server pack over a Minecraft version change', async () => {
		const pack = await make();
		await P.addMod(pack.id, 'sodium');
		await P.addResourcePack(pack.id, 'fresh');
		await P.setServerPack(pack.id, 'fresh');
		const preview = await P.previewVersionChange(pack.id, '1.20.1');
		expect(preview.compatible.map((c) => c.title)).toContain('FRESH');
		await P.applyVersionChange(pack.id, '1.20.1', true);
		const after = P.getPack(pack.id);
		expect(after.files.find((f) => f.projectId === 'fresh')!.path).toBe(
			'resourcepacks/fresh-1.0.zip'
		);
		expect(after).toMatchObject({ serverPackProjectId: 'fresh', serverPackVersionNumber: '1.0' });
	});

	it('drops the server pack when it has no version for the new Minecraft version', async () => {
		const pack = await make();
		await P.setServerPack(pack.id, 'newonly');
		await P.applyVersionChange(pack.id, '1.20.1', true);
		expect(P.getPack(pack.id).serverPackProjectId).toBeNull();
	});
});

describe('the server resource pack', () => {
	it('is set, kept on a copy, and cleared, each a new revision', async () => {
		const pack = await make();
		expect(await P.setServerPack(pack.id, 'fresh')).toEqual({ title: 'FRESH', version: '2.0' });
		expect(P.getPack(pack.id)).toMatchObject({
			serverPackProjectId: 'fresh',
			serverPackVersionId: 'fresh-2.0',
			serverPackTitle: 'FRESH',
			revision: 2
		});
		const copy = P.duplicatePack(pack.id);
		expect(P.getPack(copy.id).serverPackProjectId).toBe('fresh');
		P.clearServerPack(pack.id);
		expect(P.getPack(pack.id)).toMatchObject({ serverPackProjectId: null, revision: 3 });
	});
});
