import { describe, expect, it } from 'vitest';

import { CF_CLASS, CF_HASH_ALGO, CF_RELEASE } from '#lib/server/curseforge.js';
import { zipOf } from '#test/zip.js';

import { parseCfLoader, readCfManifest, resolveCfPack } from './cfpack';

function makePackZip(manifest: unknown, extra: Record<string, string> = {}) {
	return zipOf({ 'manifest.json': JSON.stringify(manifest), ...extra });
}

describe('parseCfLoader', () => {
	it('parses forge, neoforge, fabric, and quilt loader ids', () => {
		expect(parseCfLoader('neoforge-21.1.72')).toEqual({
			loader: 'neoforge',
			loaderVersion: '21.1.72'
		});
		expect(parseCfLoader('forge-47.3.0')).toEqual({ loader: 'forge', loaderVersion: '47.3.0' });
		expect(parseCfLoader('fabric-0.16.10')).toEqual({
			loader: 'fabric',
			loaderVersion: '0.16.10'
		});
		expect(parseCfLoader('quilt-0.26.0')).toEqual({ loader: 'quilt', loaderVersion: '0.26.0' });
		expect(parseCfLoader('unknown-1.0')).toBeNull();
	});
});

describe('readCfManifest & resolveCfPack', () => {
	it('splits downloadable files from third-party-blocked files and extracts overrides', async () => {
		const zip = await makePackZip(
			{
				minecraft: {
					version: '1.21.1',
					modLoaders: [{ id: 'neoforge-21.1.72', primary: true }]
				},
				name: 'Test Pack',
				version: '2.0.0',
				overrides: 'overrides',
				files: [
					{ projectID: 10, fileID: 100, required: true },
					{ projectID: 20, fileID: 200, required: true }
				]
			},
			{ 'overrides/config/test.toml': 'enabled = true\n' }
		);

		const manifest = readCfManifest(zip);
		expect(manifest.loader).toBe('neoforge');
		expect(manifest.loaderVersion).toBe('21.1.72');
		expect([...manifest.overrides.keys()]).toEqual(['config/test.toml']);

		const resolved = await resolveCfPack(zip, {
			getFiles: async () => [
				{
					id: 100,
					modId: 10,
					displayName: 'JEI 19.0',
					fileName: 'jei.jar',
					releaseType: CF_RELEASE.release,
					fileLength: 500,
					fileDate: '2026-01-01T00:00:00Z',
					downloadUrl: 'https://edge.forgecdn.net/files/100/jei.jar',
					fileFingerprint: 111,
					hashes: [{ value: 'sha1jei', algo: CF_HASH_ALGO.sha1 }],
					gameVersions: ['1.21.1'],
					dependencies: []
				},
				{
					id: 200,
					modId: 20,
					displayName: 'OptOut 1.0',
					fileName: 'optout.jar',
					releaseType: CF_RELEASE.release,
					fileLength: 300,
					fileDate: '2026-01-01T00:00:00Z',
					downloadUrl: null,
					fileFingerprint: 222,
					hashes: [{ value: 'sha1opt', algo: CF_HASH_ALGO.sha1 }],
					gameVersions: ['1.21.1'],
					dependencies: []
				}
			],
			getMods: async () => [
				{
					id: 10,
					classId: CF_CLASS.mods,
					name: 'JEI',
					slug: 'jei',
					summary: '',
					downloadCount: 1,
					logo: null,
					authors: [],
					categories: [],
					links: { websiteUrl: 'https://www.curseforge.com/minecraft/mc-mods/jei' }
				},
				{
					id: 20,
					classId: CF_CLASS.mods,
					name: 'OptOut',
					slug: 'optout',
					summary: '',
					downloadCount: 1,
					logo: null,
					authors: [],
					categories: [],
					links: { websiteUrl: 'https://www.curseforge.com/minecraft/mc-mods/optout' }
				}
			]
		});

		expect(resolved.mrpack.files).toHaveLength(1);
		expect(resolved.mrpack.files[0].path).toBe('mods/jei.jar');
		expect(resolved.tracked.get('mods/jei.jar')?.title).toBe('JEI');
		expect(resolved.blocked).toHaveLength(1);
		expect(resolved.blocked[0]).toMatchObject({
			projectId: '20',
			fileId: '200',
			fileName: 'optout.jar',
			path: 'mods/optout.jar',
			manualUrl: 'https://www.curseforge.com/minecraft/mc-mods/optout/download/200'
		});
	});
});
