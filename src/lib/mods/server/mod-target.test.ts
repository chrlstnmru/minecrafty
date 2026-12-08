import { describe, expect, it } from 'vitest';

import type { ModrinthProject, ModrinthVersion } from '#lib/server/modrinth.js';

import {
	compatibleVersions,
	latestVersions,
	modTarget,
	pickFile,
	pickVersion,
	planMods,
	projectSides,
	resolveVersion,
	resourcePackTarget,
	searchTarget,
	versionChoice,
	type ModrinthSource
} from './mod-target';

type Dep = ModrinthVersion['dependencies'][number];

const required = (project_id: string, version_id: string | null = null): Dep => ({
	project_id,
	version_id,
	dependency_type: 'required'
});

function version(
	project: string,
	opts: Partial<ModrinthVersion> & { deps?: Dep[]; filename?: string } = {}
): ModrinthVersion {
	const { deps = [], filename = `${project}.jar`, ...rest } = opts;
	return {
		id: `${project}-v1`,
		project_id: project,
		version_number: '1.0',
		date_published: '2026-01-01T00:00:00Z',
		game_versions: ['1.21.4'],
		loaders: ['fabric'],
		version_type: 'release',
		files: [
			{
				url: `https://cdn.example/${filename}`,
				filename,
				primary: true,
				size: 1,
				hashes: { sha1: 'a', sha512: 'b' }
			}
		],
		dependencies: deps,
		...rest
	};
}

function fakeSource(
	opts: {
		versions?: ModrinthVersion[];
		projects?: ModrinthProject[];
		latest?: Record<string, ModrinthVersion>;
	} = {}
) {
	const versions = opts.versions ?? [];
	const projects = opts.projects ?? [];
	const latest = opts.latest ?? {};
	const calls = {
		search: [] as Parameters<ModrinthSource['searchProjects']>[0][],
		list: [] as { projectId: string; loaders: string[]; mc?: string }[],
		getVersion: [] as string[],
		latest: [] as { hashes: string[]; loaders: string[]; mc: string }[],
		projects: [] as string[][]
	};
	const source: ModrinthSource = {
		searchProjects: async (params) => {
			calls.search.push(params);
			return { hits: [], total_hits: 0 };
		},
		listVersions: async (projectId, loaders, mc) => {
			calls.list.push({ projectId, loaders, mc });
			return versions.filter((v) => v.project_id === projectId);
		},
		getVersion: async (id) => {
			calls.getVersion.push(id);
			const found = versions.find((v) => v.id === id);
			if (!found) throw new Error(`no version ${id}`);
			return found;
		},
		latestVersions: async (hashes, loaders, mc) => {
			calls.latest.push({ hashes, loaders, mc });
			return Object.fromEntries(hashes.filter((h) => latest[h]).map((h) => [h, latest[h]]));
		},
		getProjects: async (ids) => {
			calls.projects.push(ids);
			return projects.filter((p) => ids.includes(p.id));
		}
	};
	return { source, calls };
}

describe('targets', () => {
	it('lets Quilt match Fabric mods, and Purpur match Paper plugins', () => {
		expect(modTarget({ loader: 'quilt', mcVersion: '1.21.1' })).toEqual({
			kind: 'mod',
			loader: 'quilt',
			loaders: ['quilt', 'fabric'],
			plugins: false,
			mcVersion: '1.21.1'
		});
		expect(modTarget({ loader: 'purpur', mcVersion: '1.21.1' })).toEqual({
			kind: 'mod',
			loader: 'purpur',
			loaders: ['purpur', 'paper', 'spigot', 'bukkit'],
			plugins: true,
			mcVersion: '1.21.1'
		});
	});

	it('builds a loader-free target for resource packs and server packs', () => {
		expect(resourcePackTarget({ mcVersion: '1.21.1' })).toEqual({
			kind: 'resourcepack',
			loader: null,
			loaders: [],
			plugins: false,
			mcVersion: '1.21.1'
		});
	});
});

describe('searchTarget', () => {
	it('searches mods with compatible loaders and resource packs with type resourcepack', async () => {
		const { source, calls } = fakeSource();
		await searchTarget(modTarget({ loader: 'quilt', mcVersion: '1.21.4' }), 'sodium', 10, source);
		await searchTarget(modTarget({ loader: 'paper', mcVersion: '1.21.4' }), 'luck', 5, source);
		await searchTarget(resourcePackTarget({ mcVersion: '1.21.4' }), 'fresh', 8, source);

		expect(calls.search).toEqual([
			{ query: 'sodium', loaders: ['quilt', 'fabric'], plugins: false, mc: '1.21.4', limit: 10 },
			{
				query: 'luck',
				loaders: ['paper', 'spigot', 'bukkit'],
				plugins: true,
				mc: '1.21.4',
				limit: 5
			},
			{ query: 'fresh', loaders: [], type: 'resourcepack', mc: '1.21.4', limit: 8 }
		]);
	});
});

describe('compatibleVersions and resolveVersion', () => {
	const fabric = modTarget({ loader: 'fabric', mcVersion: '1.21.4' });
	const pack = resourcePackTarget({ mcVersion: '1.21.4' });

	it('forwards the target loaders and Minecraft version', async () => {
		const { source, calls } = fakeSource({ versions: [version('sodium')] });
		await compatibleVersions(modTarget({ loader: 'quilt', mcVersion: '1.21.4' }), 'sodium', source);
		await compatibleVersions(pack, 'fresh', source);
		expect(calls.list).toEqual([
			{ projectId: 'sodium', loaders: ['quilt', 'fabric'], mc: '1.21.4' },
			{ projectId: 'fresh', loaders: [], mc: '1.21.4' }
		]);
	});

	it('picks the requested version or newest release, and reports target-specific errors', async () => {
		const beta = version('sodium', { id: 'sodium-beta', version_type: 'beta' });
		const rel = version('sodium', { id: 'sodium-rel', version_type: 'release' });
		const { source } = fakeSource({ versions: [beta, rel] });

		expect((await resolveVersion(fabric, 'sodium', undefined, source)).id).toBe('sodium-rel');
		expect((await resolveVersion(fabric, 'sodium', 'sodium-beta', source)).id).toBe('sodium-beta');

		await expect(resolveVersion(fabric, 'sodium', 'other', source)).rejects.toThrow(
			'That version does not run on fabric 1.21.4'
		);
		await expect(resolveVersion(fabric, 'missing', undefined, source)).rejects.toThrow(
			'No fabric version for Minecraft 1.21.4 was found'
		);
		await expect(resolveVersion(pack, 'sodium', 'other', source)).rejects.toThrow(
			'That version is not for Minecraft 1.21.4'
		);
		await expect(resolveVersion(pack, 'missing', undefined, source)).rejects.toThrow(
			'No version for Minecraft 1.21.4 was found'
		);
	});
});

describe('versionChoice, pickVersion and pickFile', () => {
	it('keeps only what a version picker shows', () => {
		const v = version('x', {
			id: 'v1',
			version_number: '1.0',
			version_type: 'beta',
			date_published: '2025-01-01'
		});
		expect(versionChoice(v)).toEqual({
			id: 'v1',
			versionNumber: '1.0',
			versionType: 'beta',
			publishedAt: '2025-01-01'
		});
	});

	it('prefers a release over a newer beta, and falls back to the newest', () => {
		const beta = version('x', { id: 'beta', version_type: 'beta' });
		const release = version('x', { id: 'rel' });
		expect(pickVersion([beta, release])?.id).toBe('rel');
		expect(pickVersion([beta])?.id).toBe('beta');
		expect(pickVersion([])).toBeUndefined();
	});

	it('prefers the primary file and checks the extension unless skipped', () => {
		const v = version('x');
		v.files.unshift({ ...v.files[0], primary: false, filename: 'x-sources.jar' });
		expect(pickFile(v).filename).toBe('x.jar');

		const zip = version('pack', { filename: 'pack.zip' });
		expect(pickFile(zip, '.zip').filename).toBe('pack.zip');
		expect(pickFile(version('pack', { filename: 'weird/name.bin' }), null).filename).toBe(
			'weird/name.bin'
		);
	});

	it.each(['../x.jar', 'sub/x.jar', '.hidden.jar', 'x.zip'])(
		'refuses the file name %s for a jar',
		(filename) => {
			expect(() => pickFile(version('x', { filename }))).toThrow(/Refusing unexpected file name/);
		}
	);

	it('refuses a version with no files', () => {
		expect(() => pickFile(version('x', { files: [] }))).toThrow(/no files/);
	});
});

describe('planMods', () => {
	const fabric = modTarget({ loader: 'fabric', mcVersion: '1.21.4' });

	it('plans the project with its required dependencies, and records who needed them', async () => {
		const { source } = fakeSource({
			versions: [
				version('sodium', { deps: [required('fabric-api')] }),
				version('fabric-api', { deps: [required('base')] }),
				version('base')
			]
		});
		const { planned, skipped } = await planMods(fabric, new Set(), 'sodium', { source });
		expect([...planned].map(([id, p]) => [id, p.dependencyOf])).toEqual([
			['sodium', null],
			['fabric-api', 'sodium'],
			['base', 'fabric-api']
		]);
		expect(skipped).toEqual([]);
	});

	it('leaves out optional dependencies and those already present', async () => {
		const { source, calls } = fakeSource({
			versions: [
				version('sodium', {
					deps: [
						required('fabric-api'),
						{ project_id: 'extra', version_id: null, dependency_type: 'optional' }
					]
				}),
				version('fabric-api'),
				version('extra')
			]
		});
		const { planned } = await planMods(fabric, new Set(['fabric-api']), 'sodium', { source });
		expect([...planned.keys()]).toEqual(['sodium']);
		expect(calls.list.map((c) => c.projectId)).not.toContain('extra');
	});

	it('skips a dependency with no compatible version, but fails when the project itself has none', async () => {
		const { source } = fakeSource({
			versions: [version('sodium', { deps: [required('gone')] })]
		});
		const { planned, skipped } = await planMods(fabric, new Set(), 'sodium', { source });
		expect([...planned.keys()]).toEqual(['sodium']);
		expect(skipped).toEqual(['gone']);

		await expect(planMods(fabric, new Set(), 'missing', { source })).rejects.toThrow(
			'No fabric version for Minecraft 1.21.4 was found'
		);
	});

	it('uses the version a dependency pins, not the newest release', async () => {
		const pinned = version('lib', { id: 'lib-old', version_number: '0.9' });
		const { source, calls } = fakeSource({
			versions: [version('sodium', { deps: [required('lib', 'lib-old')] }), version('lib'), pinned]
		});
		const { planned } = await planMods(fabric, new Set(), 'sodium', { source });
		expect(planned.get('lib')?.version.id).toBe('lib-old');
		expect(calls.getVersion).toContain('lib-old');
	});

	it('plans a chosen root version even when the project is present, as an update does', async () => {
		const chosen = version('sodium', { id: 'sodium-new', version_number: '2.0' });
		const { source } = fakeSource();
		const { planned } = await planMods(fabric, new Set(['sodium']), 'sodium', {
			root: chosen,
			source
		});
		expect(planned.get('sodium')?.version).toBe(chosen);
	});

	it('does not plan a project twice when two mods need it', async () => {
		const { source } = fakeSource({
			versions: [version('a', { deps: [required('c')] }), version('b'), version('c')]
		});
		const first = await planMods(fabric, new Set(), 'a', { source });
		expect([...first.planned.keys()]).toEqual(['a', 'c']);
		const second = await planMods(fabric, new Set(first.planned.keys()), 'b', { source });
		expect([...second.planned.keys()]).toEqual(['b']);
	});
});

describe('latestVersions', () => {
	it('queries by target loaders and skips the call when given no hashes', async () => {
		const newest = version('sodium', { id: 'sodium-v2', version_number: '2.0' });
		const { source, calls } = fakeSource({ latest: { h1: newest } });
		const quilt = modTarget({ loader: 'quilt', mcVersion: '1.21.4' });

		expect(await latestVersions(quilt, [], source)).toEqual({});
		expect(calls.latest).toEqual([]);

		expect(await latestVersions(quilt, ['h1', 'h2'], source)).toEqual({ h1: newest });
		expect(calls.latest).toEqual([
			{ hashes: ['h1', 'h2'], loaders: ['quilt', 'fabric'], mc: '1.21.4' }
		]);
	});
});

describe('projectSides', () => {
	it('reports where each project runs, omits unknown ones, and skips empty input', async () => {
		const { source, calls } = fakeSource({
			projects: [
				{
					id: 'SODIUM',
					title: 'Sodium',
					icon_url: null,
					client_side: 'required',
					server_side: 'unsupported'
				},
				{
					id: 'LITHIUM',
					title: 'Lithium',
					icon_url: null,
					client_side: 'optional',
					server_side: 'required'
				}
			]
		});

		expect((await projectSides([], source)).size).toBe(0);
		expect(calls.projects).toEqual([]);

		const sides = await projectSides(['SODIUM', 'LITHIUM', 'GONE'], source);
		expect(sides.get('SODIUM')).toEqual({ clientSide: 'required', serverSide: 'unsupported' });
		expect(sides.get('LITHIUM')).toEqual({ clientSide: 'optional', serverSide: 'required' });
		expect(sides.has('GONE')).toBe(false);
	});
});
