import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
	CF_CLASS,
	CF_LOADER,
	clearCurseForgeKey,
	curseForgeKeyStatus,
	getCurseForgeKey,
	getFileDownloadUrl,
	getFiles,
	getFingerprints,
	getMod,
	getModFile,
	getModFiles,
	getMods,
	manualDownloadUrl,
	searchMods,
	setCurseForgeFetch,
	setCurseForgeKey,
	testApiKey
} from './curseforge';

const json = (body: unknown, status = 200) =>
	new Response(JSON.stringify(body), {
		status,
		headers: { 'Content-Type': 'application/json' }
	});

describe('curseforge key configuration', () => {
	const prevEnv = process.env.MINECRAFTY_CURSEFORGE_KEY;

	beforeEach(() => {
		clearCurseForgeKey();
		delete process.env.MINECRAFTY_CURSEFORGE_KEY;
	});

	afterEach(() => {
		clearCurseForgeKey();
		if (prevEnv === undefined) delete process.env.MINECRAFTY_CURSEFORGE_KEY;
		else process.env.MINECRAFTY_CURSEFORGE_KEY = prevEnv;
		setCurseForgeFetch(fetch);
	});

	it('reports none, env fallback, and settings precedence', () => {
		expect(curseForgeKeyStatus()).toEqual({ configured: false, source: 'none' });
		expect(getCurseForgeKey()).toBeUndefined();

		process.env.MINECRAFTY_CURSEFORGE_KEY = 'env-key';
		expect(curseForgeKeyStatus()).toEqual({ configured: true, source: 'env' });
		expect(getCurseForgeKey()).toBe('env-key');

		setCurseForgeKey('  saved-key  ');
		expect(curseForgeKeyStatus()).toEqual({ configured: true, source: 'settings' });
		expect(getCurseForgeKey()).toBe('saved-key');

		clearCurseForgeKey();
		expect(curseForgeKeyStatus()).toEqual({ configured: true, source: 'env' });
		expect(getCurseForgeKey()).toBe('env-key');
	});

	it('rejects an empty key', () => {
		expect(() => setCurseForgeKey('   ')).toThrow('Enter a CurseForge API key');
	});
});

describe('curseforge HTTP client', () => {
	const prevEnv = process.env.MINECRAFTY_CURSEFORGE_KEY;

	beforeEach(() => {
		clearCurseForgeKey();
		delete process.env.MINECRAFTY_CURSEFORGE_KEY;
		setCurseForgeKey('test-cf-key');
	});

	afterEach(() => {
		clearCurseForgeKey();
		if (prevEnv === undefined) delete process.env.MINECRAFTY_CURSEFORGE_KEY;
		else process.env.MINECRAFTY_CURSEFORGE_KEY = prevEnv;
		setCurseForgeFetch(fetch);
	});

	it('refuses requests when no key is configured', async () => {
		clearCurseForgeKey();
		await expect(testApiKey()).rejects.toThrow('CurseForge API key is not configured');
	});

	it('sends x-api-key and validates key via /games/432', async () => {
		let seenUrl = '';
		let seenKey = '';
		setCurseForgeFetch(async (input, init) => {
			seenUrl = String(input);
			seenKey = new Headers(init?.headers).get('x-api-key') ?? '';
			return json({ data: { id: 432 } });
		});

		await testApiKey('override-key');
		expect(seenUrl).toBe('https://api.curseforge.com/v1/games/432');
		expect(seenKey).toBe('override-key');
	});

	it('surfaces clear errors for 403 and 429', async () => {
		setCurseForgeFetch(async () => json({}, 403));
		await expect(testApiKey()).rejects.toThrow('CurseForge rejected the API key');

		setCurseForgeFetch(async () => json({}, 429));
		await expect(testApiKey()).rejects.toThrow('rate limiting');
	});

	it('builds searchMods query parameters for single and multiple loaders', async () => {
		const urls: URL[] = [];
		setCurseForgeFetch(async (input) => {
			urls.push(new URL(String(input)));
			return json({
				data: [],
				pagination: { index: 0, pageSize: 20, resultCount: 0, totalCount: 0 }
			});
		});

		await searchMods({
			query: 'sodium',
			classId: CF_CLASS.mods,
			gameVersion: '1.21.1',
			modLoaderTypes: [CF_LOADER.fabric]
		});
		expect(urls[0].searchParams.get('gameId')).toBe('432');
		expect(urls[0].searchParams.get('classId')).toBe('6');
		expect(urls[0].searchParams.get('searchFilter')).toBe('sodium');
		expect(urls[0].searchParams.get('modLoaderType')).toBe('4');

		await searchMods({
			query: '',
			classId: CF_CLASS.mods,
			modLoaderTypes: [CF_LOADER.quilt, CF_LOADER.fabric]
		});
		expect(urls[1].searchParams.get('modLoaderTypes')).toBe('[5,4]');
		expect(urls[1].searchParams.has('searchFilter')).toBe(false);
	});

	it('fetches mods, files, and fingerprints', async () => {
		setCurseForgeFetch(async (input, init) => {
			const url = new URL(String(input));
			if (url.pathname === '/v1/mods/10') return json({ data: { id: 10, name: 'Mod' } });
			if (url.pathname === '/v1/mods' && init?.method === 'POST') {
				const { modIds } = JSON.parse(String(init.body)) as { modIds: number[] };
				return json({ data: modIds.map((id) => ({ id, name: `Mod ${id}` })) });
			}
			if (url.pathname === '/v1/mods/10/files') {
				return json({
					data: [{ id: 100, modId: 10 }],
					pagination: { index: 0, pageSize: 50, resultCount: 1, totalCount: 1 }
				});
			}
			if (url.pathname === '/v1/mods/10/files/100') {
				return json({ data: { id: 100, modId: 10 } });
			}
			if (url.pathname === '/v1/mods/files' && init?.method === 'POST') {
				const { fileIds } = JSON.parse(String(init.body)) as { fileIds: number[] };
				return json({ data: fileIds.map((id) => ({ id, modId: 10 })) });
			}
			if (url.pathname === '/v1/fingerprints/432' && init?.method === 'POST') {
				return json({ data: { exactMatches: [], unmatchedFingerprints: [123] } });
			}
			throw new Error(`unexpected ${url.pathname}`);
		});

		expect((await getMod(10)).id).toBe(10);
		expect((await getMods([10, 10, 20])).map((m) => m.id)).toEqual([10, 20]);
		expect((await getModFiles(10)).data[0].id).toBe(100);
		expect((await getModFile(10, 100)).id).toBe(100);
		expect((await getFiles([100, 100])).map((f) => f.id)).toEqual([100]);
		expect((await getFingerprints([123])).unmatchedFingerprints).toEqual([123]);
		expect(await getFingerprints([])).toEqual({ exactMatches: [], unmatchedFingerprints: [] });
	});

	it('returns null from getFileDownloadUrl on 403 (third-party downloads disabled)', async () => {
		setCurseForgeFetch(async () => json({}, 403));
		expect(await getFileDownloadUrl(10, 100)).toBeNull();

		setCurseForgeFetch(async () => json({ data: 'https://edge.forgecdn.net/files/1/mod.jar' }));
		expect(await getFileDownloadUrl(10, 100)).toBe('https://edge.forgecdn.net/files/1/mod.jar');
	});

	it('formats manual download URLs by class', () => {
		expect(manualDownloadUrl('jei', 999, CF_CLASS.mods)).toBe(
			'https://www.curseforge.com/minecraft/mc-mods/jei/download/999'
		);
		expect(manualDownloadUrl('all-the-mods-10', 888, CF_CLASS.modpacks)).toBe(
			'https://www.curseforge.com/minecraft/modpacks/all-the-mods-10/download/888'
		);
		expect(manualDownloadUrl('faithful', 777, CF_CLASS.resourcePacks)).toBe(
			'https://www.curseforge.com/minecraft/texture-packs/faithful/download/777'
		);
	});
});
