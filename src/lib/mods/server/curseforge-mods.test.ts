import { describe, expect, it } from 'vitest';

import {
	CF_CLASS,
	CF_HASH_ALGO,
	CF_LOADER,
	CF_RELATION,
	CF_RELEASE,
	type CurseForgeFile,
	type CurseForgeMod
} from '#lib/server/curseforge.js';
import { curseforgeFingerprint } from '#lib/server/murmur2.js';

import {
	checkCurseForgeUpdates,
	compatibleCurseForgeFiles,
	curseforgeClassId,
	curseforgeLoaderTypes,
	curseforgeSha1,
	curseforgeVersionChoice,
	matchSuppliedFiles,
	planCurseForgeMods,
	resolveCurseForgeFile,
	searchCurseForge,
	validateCurseForgeFileName
} from './curseforge-mods';
import { modTarget, resourcePackTarget } from './mod-target';

const file = (over: Partial<CurseForgeFile> = {}): CurseForgeFile => ({
	id: 100,
	modId: 10,
	displayName: 'jei-1.21.1-19.0.jar',
	fileName: 'jei-1.21.1-19.0.jar',
	releaseType: CF_RELEASE.release,
	fileLength: 1024,
	fileDate: '2026-01-10T00:00:00Z',
	downloadUrl: 'https://edge.forgecdn.net/files/100/jei.jar',
	fileFingerprint: 123456,
	hashes: [{ value: 'abc123sha1', algo: CF_HASH_ALGO.sha1 }],
	gameVersions: ['1.21.1', 'Fabric'],
	dependencies: [],
	...over
});

const mod = (over: Partial<CurseForgeMod> = {}): CurseForgeMod => ({
	id: 10,
	classId: CF_CLASS.mods,
	name: 'JEI',
	slug: 'jei',
	summary: 'Just Enough Items',
	downloadCount: 500000,
	logo: { thumbnailUrl: 'https://media.forgecdn.net/jei.png' },
	authors: [{ name: 'mezz' }],
	categories: [{ id: 1, name: 'Utility', slug: 'utility' }],
	links: { websiteUrl: 'https://www.curseforge.com/minecraft/mc-mods/jei' },
	...over
});

describe('curseforge target mapping', () => {
	it('maps loaders, quilt fallback, plugins, and resource packs', () => {
		expect(curseforgeClassId(modTarget({ loader: 'fabric', mcVersion: '1.21.1' }))).toBe(
			CF_CLASS.mods
		);
		expect(curseforgeLoaderTypes(modTarget({ loader: 'quilt', mcVersion: '1.21.1' }))).toEqual([
			CF_LOADER.quilt,
			CF_LOADER.fabric
		]);
		expect(curseforgeClassId(modTarget({ loader: 'paper', mcVersion: '1.21.1' }))).toBe(
			CF_CLASS.plugins
		);
		expect(curseforgeLoaderTypes(modTarget({ loader: 'paper', mcVersion: '1.21.1' }))).toEqual([]);
		expect(curseforgeClassId(resourcePackTarget({ mcVersion: '1.21.1' }))).toBe(
			CF_CLASS.resourcePacks
		);
	});
});

describe('searchCurseForge', () => {
	it('normalizes CurseForge mods into catalog hits', async () => {
		const res = await searchCurseForge(
			modTarget({ loader: 'fabric', mcVersion: '1.21.1' }),
			'jei',
			20,
			{
				searchMods: async () => ({
					data: [mod()],
					pagination: { index: 0, pageSize: 20, resultCount: 1, totalCount: 1 }
				})
			}
		);
		expect(res.total).toBe(1);
		expect(res.hits[0]).toEqual({
			project_id: '10',
			slug: 'jei',
			title: 'JEI',
			description: 'Just Enough Items',
			icon_url: 'https://media.forgecdn.net/jei.png',
			author: 'mezz',
			downloads: 500000,
			categories: ['utility'],
			client_side: null,
			server_side: null
		});
	});

	it('paginates in chunks of 50 when limit exceeds CurseForge max pageSize', async () => {
		const calls: { index?: number; pageSize?: number }[] = [];
		const res = await searchCurseForge(
			modTarget({ loader: 'fabric', mcVersion: '1.21.1' }),
			'',
			60,
			{
				searchMods: async (opts) => {
					calls.push({ index: opts.index, pageSize: opts.pageSize });
					const count = opts.pageSize ?? 50;
					const start = opts.index ?? 0;
					return {
						data: Array.from({ length: count }, (_, i) => mod({ id: start + i + 1 })),
						pagination: { index: start, pageSize: count, resultCount: count, totalCount: 120 }
					};
				}
			}
		);
		expect(calls).toEqual([
			{ index: 0, pageSize: 50 },
			{ index: 50, pageSize: 10 }
		]);
		expect(res.hits).toHaveLength(60);
		expect(res.total).toBe(120);
	});
});

describe('compatibleCurseForgeFiles & resolveCurseForgeFile', () => {
	it('merges and deduplicates quilt + fabric files newest first', async () => {
		const target = modTarget({ loader: 'quilt', mcVersion: '1.21.1' });
		const files = await compatibleCurseForgeFiles(target, '10', {
			getModFiles: async (_id, opts) => ({
				data:
					opts?.modLoaderType === CF_LOADER.quilt
						? [file({ id: 2, fileDate: '2026-02-01T00:00:00Z' })]
						: [
								file({ id: 2, fileDate: '2026-02-01T00:00:00Z' }),
								file({ id: 3, fileDate: '2026-03-01T00:00:00Z' })
							],
				pagination: { index: 0, pageSize: 50, resultCount: 1, totalCount: 1 }
			})
		});
		expect(files.map((f) => f.id)).toEqual([3, 2]);
	});

	it('prefers stable release when resolving without versionId', async () => {
		const target = modTarget({ loader: 'fabric', mcVersion: '1.21.1' });
		const chosen = await resolveCurseForgeFile(target, '10', undefined, {
			getModFiles: async () => ({
				data: [
					file({ id: 2, releaseType: CF_RELEASE.beta, fileDate: '2026-03-01T00:00:00Z' }),
					file({ id: 1, releaseType: CF_RELEASE.release, fileDate: '2026-02-01T00:00:00Z' })
				],
				pagination: { index: 0, pageSize: 50, resultCount: 2, totalCount: 2 }
			})
		});
		expect(chosen.id).toBe(1);
		expect(curseforgeVersionChoice(chosen).versionType).toBe('release');
	});
});

describe('planCurseForgeMods', () => {
	it('plans required dependencies and skips incompatible ones', async () => {
		const target = modTarget({ loader: 'fabric', mcVersion: '1.21.1' });
		const catalog: Record<number, CurseForgeFile[]> = {
			10: [
				file({
					id: 100,
					modId: 10,
					dependencies: [
						{ modId: 20, relationType: CF_RELATION.required },
						{ modId: 30, relationType: CF_RELATION.required },
						{ modId: 40, relationType: CF_RELATION.optional }
					]
				})
			],
			20: [file({ id: 200, modId: 20, fileName: 'dep.jar' })],
			30: []
		};
		const { planned, skipped } = await planCurseForgeMods(target, new Set(), '10', {
			source: {
				getModFiles: async (id) => ({
					data: catalog[id] ?? [],
					pagination: { index: 0, pageSize: 50, resultCount: 0, totalCount: 0 }
				})
			}
		});
		expect([...planned.keys()]).toEqual(['10', '20']);
		expect(planned.get('20')?.dependencyOf).toBe('10');
		expect(skipped).toEqual(['30']);
	});
});

describe('checkCurseForgeUpdates & helpers', () => {
	it('offers newer stable releases only', async () => {
		const target = modTarget({ loader: 'fabric', mcVersion: '1.21.1' });
		const updates = await checkCurseForgeUpdates(
			target,
			[
				{ id: 1, projectId: '10', versionId: '100' },
				{ id: 2, projectId: '20', versionId: '200' }
			],
			{
				getModFiles: async (id) => ({
					data:
						id === 10
							? [
									file({ id: 102, releaseType: CF_RELEASE.beta, fileDate: '2026-04-01T00:00:00Z' }),
									file({
										id: 101,
										releaseType: CF_RELEASE.release,
										displayName: '1.2.0',
										fileDate: '2026-03-01T00:00:00Z'
									})
								]
							: [file({ id: 200, releaseType: CF_RELEASE.release })],
					pagination: { index: 0, pageSize: 50, resultCount: 1, totalCount: 1 }
				})
			}
		);
		expect(updates).toEqual([{ modId: 1, versionId: '101', versionNumber: '1.2.0' }]);
	});

	it('validates filenames and extracts sha1 hash', () => {
		expect(validateCurseForgeFileName(file({ fileName: 'mod.jar' }))).toBe('mod.jar');
		expect(() => validateCurseForgeFileName(file({ fileName: '../evil.jar' }))).toThrow('Refusing');
		expect(curseforgeSha1(file())).toBe('abc123sha1');
	});
});

describe('matchSuppliedFiles', () => {
	const bytesA = new TextEncoder().encode('fake-jar-contents-A');
	const sha1A = new Bun.CryptoHasher('sha1').update(bytesA).digest('hex');
	const fpA = curseforgeFingerprint(bytesA);

	const bytesB = new TextEncoder().encode('fake-jar-contents-B');
	const fpB = curseforgeFingerprint(bytesB);

	const expected = [
		{
			projectId: '10',
			fileId: '100',
			title: 'Mod A',
			fileName: 'mod-a.jar',
			manualUrl: 'https://www.curseforge.com/minecraft/mc-mods/mod-a/download/100',
			fingerprint: fpA,
			sha1: sha1A
		},
		{
			projectId: '20',
			fileId: '200',
			title: 'Mod B',
			fileName: 'mod-b.jar',
			manualUrl: 'https://www.curseforge.com/minecraft/mc-mods/mod-b/download/200',
			fingerprint: fpB,
			sha1: null
		}
	];

	it('matches uploads by sha1 and Murmur2 fingerprint', () => {
		const matched = matchSuppliedFiles(expected, [
			{ name: 'renamed-a.jar', bytes: bytesA },
			{ name: 'mod-b.jar', bytes: bytesB }
		]);
		expect(matched.get('10')).toBe(bytesA);
		expect(matched.get('20')).toBe(bytesB);
	});

	it('rejects an unrecognized jar', () => {
		expect(() =>
			matchSuppliedFiles(expected, [{ name: 'wrong.jar', bytes: new Uint8Array([1, 2, 3]) }])
		).toThrow('wrong.jar does not match');
	});

	it('reports missing files when not all blocked jars were uploaded', () => {
		expect(() => matchSuppliedFiles(expected, [{ name: 'mod-a.jar', bytes: bytesA }])).toThrow(
			'Still missing required files: mod-b.jar'
		);
	});
});
