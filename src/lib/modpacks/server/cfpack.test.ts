import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

import { CF_CLASS, CF_HASH_ALGO, CF_RELEASE } from '#lib/server/curseforge.js';
import { zipOf } from '#test/zip.js';

import {
	extractCfServerPack,
	parseCfLoader,
	readCfManifest,
	readCfServerPack,
	resolveCfPack
} from './cfpack';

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

	it('routes shaderpacks, datapacks, and .zip entries without rejecting them as .jar', async () => {
		const zip = await makePackZip({
			minecraft: { version: '1.20.1', modLoaders: [{ id: 'forge-47.3.0', primary: true }] },
			name: 'DeceasedCraft',
			version: '5.11.24',
			files: [
				{ projectID: 1, fileID: 101, required: true },
				{ projectID: 2, fileID: 102, required: true }
			]
		});
		const resolved = await resolveCfPack(zip, {
			getFiles: async () => [
				{
					id: 101,
					modId: 1,
					displayName: 'Complementary.zip',
					fileName: 'Complementary.zip',
					releaseType: CF_RELEASE.release,
					fileLength: 100,
					fileDate: '2026-01-01T00:00:00Z',
					downloadUrl: 'https://edge.forgecdn.net/files/101/Complementary.zip',
					fileFingerprint: 1,
					hashes: [{ value: 'ABCDEF', algo: CF_HASH_ALGO.sha1 }],
					gameVersions: ['1.20.1'],
					dependencies: []
				},
				{
					id: 102,
					modId: 2,
					displayName: 'Data.zip',
					fileName: 'Data.zip',
					releaseType: CF_RELEASE.release,
					fileLength: 100,
					fileDate: '2026-01-01T00:00:00Z',
					downloadUrl: 'https://edge.forgecdn.net/files/102/Data.zip',
					fileFingerprint: 2,
					hashes: [{ value: '123456', algo: CF_HASH_ALGO.sha1 }],
					gameVersions: ['1.20.1'],
					dependencies: []
				}
			],
			getMods: async () => [
				{
					id: 1,
					classId: 6552,
					name: 'Complementary Shaders',
					slug: 'complementary',
					summary: '',
					downloadCount: 1,
					logo: null,
					authors: [],
					categories: []
				},
				{
					id: 2,
					classId: 6945,
					name: 'Custom Datapack',
					slug: 'datapack',
					summary: '',
					downloadCount: 1,
					logo: null,
					authors: [],
					categories: []
				}
			]
		});
		expect(resolved.mrpack.files.map((f) => f.path)).toEqual([
			'shaderpacks/Complementary.zip',
			'datapacks/Data.zip'
		]);
		expect(resolved.mrpack.files[0].hashes.sha1).toBe('abcdef');
	});
});

describe('readCfServerPack', () => {
	const meta = {
		name: 'DeceasedCraft',
		summary: '',
		versionNumber: '5.11.24',
		mcVersion: '1.20.1',
		loader: 'forge' as const,
		loaderVersion: '47.4.10'
	};

	it('strips a single wrapper folder and skips launcher scripts and libraries', async () => {
		const zip = await zipOf({
			'DeceasedCraft-Server/mods/jei.jar': 'jar-bytes',
			'DeceasedCraft-Server/config/common.toml': 'a = 1',
			'DeceasedCraft-Server/kubejs/server.js': '// ok',
			'DeceasedCraft-Server/run.sh': '#!/bin/sh',
			'DeceasedCraft-Server/StartServer.bat': 'java -jar server.jar',
			'DeceasedCraft-Server/eula.txt': 'eula=true',
			'DeceasedCraft-Server/libraries/net/minecraftforge/forge.jar': 'lib',
			'DeceasedCraft-Server/forge-1.20.1-47.4.10-installer.jar': 'installer'
		});
		const pack = readCfServerPack(zip, meta);
		expect(pack).not.toBeNull();
		expect([...pack!.overrides.keys()].sort()).toEqual([
			'config/common.toml',
			'kubejs/server.js',
			'mods/jei.jar'
		]);
		expect(pack!.files).toEqual([]);
	});

	it('streams server pack straight from disk with wrapper stripping and SHA-1 hashes', async () => {
		const dir = mkdtempSync(join(tmpdir(), 'cf-sp-'));
		try {
			const zipBytes = await zipOf({
				'Pack-Server/mods/jei.jar': 'jar-bytes',
				'Pack-Server/config/test.toml': 'ok = true',
				'Pack-Server/run.sh': '#!/bin/sh',
				'Pack-Server/libraries/forge.jar': 'lib'
			});
			const zipPath = join(dir, 'server.zip');
			const dest = join(dir, 'out');
			writeFileSync(zipPath, zipBytes);

			const res = await extractCfServerPack(zipPath, dest);
			expect(res.files).toBe(2);
			expect(Object.keys(res.hashes).sort()).toEqual(['config/test.toml', 'mods/jei.jar']);
			expect(existsSync(join(dest, 'mods/jei.jar'))).toBe(true);
			expect(existsSync(join(dest, 'run.sh'))).toBe(false);
			expect(existsSync(join(dest, 'libraries/forge.jar'))).toBe(false);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});
