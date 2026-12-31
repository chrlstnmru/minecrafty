/**
 * CurseForge Core API v1 client and API key configuration.
 * All network calls go through an injectable fetch transport so tests never touch the internet.
 */
import { deleteSetting, getSetting, setSetting } from './settings';

const API = 'https://api.curseforge.com/v1';
const MINECRAFT_GAME_ID = 432;
const KEY_SETTING = 'curseforge.apiKey';
const HEADERS = {
	Accept: 'application/json',
	'User-Agent': 'minecrafty/0.0.1 (self-hosted Minecraft server panel)'
};

export const CF_CLASS = {
	plugins: 5,
	mods: 6,
	resourcePacks: 12,
	modpacks: 4471
} as const;

export const CF_LOADER = {
	any: 0,
	forge: 1,
	cauldron: 2,
	liteloader: 3,
	fabric: 4,
	quilt: 5,
	neoforge: 6
} as const;

export const CF_RELEASE = {
	release: 1,
	beta: 2,
	alpha: 3
} as const;

export const CF_RELATION = {
	embedded: 1,
	optional: 2,
	required: 3,
	tool: 4,
	incompatible: 5,
	include: 6
} as const;

export const CF_HASH_ALGO = {
	sha1: 1,
	md5: 2
} as const;

export type CurseForgeFile = {
	id: number;
	modId: number;
	displayName: string;
	fileName: string;
	releaseType: number;
	fileLength: number;
	fileDate: string;
	downloadUrl: string | null;
	fileFingerprint: number;
	hashes: { value: string; algo: number }[];
	gameVersions: string[];
	dependencies: { modId: number; relationType: number }[];
	isServerPack?: boolean;
	serverPackFileId?: number | null;
};

export type CurseForgeMod = {
	id: number;
	classId: number;
	name: string;
	slug: string;
	summary: string;
	downloadCount: number;
	logo: { thumbnailUrl?: string; url?: string } | null;
	authors: { name: string }[];
	categories: { id: number; name: string; slug: string }[];
	links?: { websiteUrl?: string };
	latestFiles?: CurseForgeFile[];
	allowModDistribution?: boolean | null;
};

export type CurseForgePagination = {
	index: number;
	pageSize: number;
	resultCount: number;
	totalCount: number;
};

export type CurseForgeFingerprintMatch = {
	id: number;
	file: CurseForgeFile;
	latestFiles: CurseForgeFile[];
};

export type CurseForgeKeyStatus = {
	configured: boolean;
	source: 'settings' | 'env' | 'none';
};

type FetchLike = (input: string | URL, init?: RequestInit) => Promise<Response>;
let transport: FetchLike = fetch;

/** Replaces the HTTP transport used by CurseForge requests (for tests). */
export function setCurseForgeFetch(next: FetchLike) {
	transport = next;
}

export function getCurseForgeKey(): string | undefined {
	const saved = getSetting(KEY_SETTING)?.trim();
	if (saved) return saved;
	const fromEnv = process.env.MINECRAFTY_CURSEFORGE_KEY?.trim();
	return fromEnv || undefined;
}

export function curseForgeKeyStatus(): CurseForgeKeyStatus {
	if (getSetting(KEY_SETTING)?.trim()) return { configured: true, source: 'settings' };
	if (process.env.MINECRAFTY_CURSEFORGE_KEY?.trim()) return { configured: true, source: 'env' };
	return { configured: false, source: 'none' };
}

export function setCurseForgeKey(key: string) {
	const trimmed = key.trim();
	if (!trimmed) throw new Error('Enter a CurseForge API key');
	setSetting(KEY_SETTING, trimmed);
}

export function clearCurseForgeKey() {
	deleteSetting(KEY_SETTING);
}

function requireKey(override?: string): string {
	const key = override?.trim() || getCurseForgeKey();
	if (!key) throw new Error('CurseForge API key is not configured. Add one in Settings.');
	return key;
}

async function request<T>(
	path: string,
	opts: {
		method?: 'GET' | 'POST';
		params?: Record<string, string>;
		body?: unknown;
		apiKey?: string;
		timeoutMs?: number;
	} = {}
): Promise<T> {
	const apiKey = requireKey(opts.apiKey);
	const url = new URL(API + path);
	if (opts.params) {
		for (const [k, v] of Object.entries(opts.params)) url.searchParams.set(k, v);
	}
	const headers: Record<string, string> = { ...HEADERS, 'x-api-key': apiKey };
	if (opts.body !== undefined) headers['Content-Type'] = 'application/json';

	const res = await transport(url, {
		method: opts.method ?? 'GET',
		headers,
		body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
		signal: AbortSignal.timeout(opts.timeoutMs ?? 15_000)
	});
	if (res.status === 401 || res.status === 403) {
		throw new Error('CurseForge rejected the API key. Check it in Settings.');
	}
	if (res.status === 429) {
		throw new Error('CurseForge is rate limiting requests, try again shortly');
	}
	if (!res.ok) throw new Error(`CurseForge responded ${res.status}`);
	return (await res.json()) as T;
}

/** Verifies an API key (or the saved one) by requesting Minecraft's game record. */
export async function testApiKey(apiKey?: string): Promise<void> {
	await request<{ data: { id: number } }>(`/games/${MINECRAFT_GAME_ID}`, { apiKey });
}

export async function searchMods(opts: {
	query: string;
	classId: number;
	gameVersion?: string;
	modLoaderTypes?: number[];
	index?: number;
	pageSize?: number;
}): Promise<{ data: CurseForgeMod[]; pagination: CurseForgePagination }> {
	const params: Record<string, string> = {
		gameId: String(MINECRAFT_GAME_ID),
		classId: String(opts.classId),
		sortField: '2',
		sortOrder: 'desc',
		index: String(opts.index ?? 0),
		pageSize: String(opts.pageSize ?? 20)
	};
	if (opts.query.trim()) params.searchFilter = opts.query.trim();
	if (opts.gameVersion) params.gameVersion = opts.gameVersion;
	if (opts.modLoaderTypes?.length === 1) {
		params.modLoaderType = String(opts.modLoaderTypes[0]);
	} else if (opts.modLoaderTypes && opts.modLoaderTypes.length > 1) {
		params.modLoaderTypes = JSON.stringify(opts.modLoaderTypes);
	}
	return request<{ data: CurseForgeMod[]; pagination: CurseForgePagination }>('/mods/search', {
		params
	});
}

export async function getMod(modId: number): Promise<CurseForgeMod> {
	const { data } = await request<{ data: CurseForgeMod }>(`/mods/${modId}`);
	return data;
}

const BATCH_SIZE = 100;

export async function getMods(modIds: number[]): Promise<CurseForgeMod[]> {
	const unique = [...new Set(modIds)];
	const mods: CurseForgeMod[] = [];
	for (let i = 0; i < unique.length; i += BATCH_SIZE) {
		const batch = unique.slice(i, i + BATCH_SIZE);
		const { data } = await request<{ data: CurseForgeMod[] }>('/mods', {
			method: 'POST',
			body: { modIds: batch }
		});
		mods.push(...data);
	}
	return mods;
}

export async function getModFiles(
	modId: number,
	opts: { gameVersion?: string; modLoaderType?: number; index?: number; pageSize?: number } = {}
): Promise<{ data: CurseForgeFile[]; pagination: CurseForgePagination }> {
	const params: Record<string, string> = {
		index: String(opts.index ?? 0),
		pageSize: String(opts.pageSize ?? 50)
	};
	if (opts.gameVersion) params.gameVersion = opts.gameVersion;
	if (opts.modLoaderType != null) params.modLoaderType = String(opts.modLoaderType);
	return request<{ data: CurseForgeFile[]; pagination: CurseForgePagination }>(
		`/mods/${modId}/files`,
		{ params }
	);
}

export async function getModFile(modId: number, fileId: number): Promise<CurseForgeFile> {
	const { data } = await request<{ data: CurseForgeFile }>(`/mods/${modId}/files/${fileId}`);
	return data;
}

export async function getFiles(fileIds: number[]): Promise<CurseForgeFile[]> {
	const unique = [...new Set(fileIds)];
	const files: CurseForgeFile[] = [];
	for (let i = 0; i < unique.length; i += BATCH_SIZE) {
		const batch = unique.slice(i, i + BATCH_SIZE);
		const { data } = await request<{ data: CurseForgeFile[] }>('/mods/files', {
			method: 'POST',
			body: { fileIds: batch },
			timeoutMs: 30_000
		});
		files.push(...data);
	}
	return files;
}

/** Matches local file Murmur2 fingerprints against CurseForge's Minecraft catalog. */
export async function getFingerprints(fingerprints: number[]): Promise<{
	exactMatches: CurseForgeFingerprintMatch[];
	unmatchedFingerprints: number[];
}> {
	if (!fingerprints.length) return { exactMatches: [], unmatchedFingerprints: [] };
	const { data } = await request<{
		data: {
			exactMatches: CurseForgeFingerprintMatch[];
			unmatchedFingerprints: number[];
		};
	}>(`/fingerprints/${MINECRAFT_GAME_ID}`, {
		method: 'POST',
		body: { fingerprints },
		timeoutMs: 30_000
	});
	return data;
}

/** Returns the direct CDN URL for a file, or null when the author disabled third-party downloads. */
export async function getFileDownloadUrl(modId: number, fileId: number): Promise<string | null> {
	const apiKey = requireKey();
	const res = await transport(`${API}/mods/${modId}/files/${fileId}/download-url`, {
		headers: { ...HEADERS, 'x-api-key': apiKey },
		signal: AbortSignal.timeout(15_000)
	});
	// CurseForge returns 403 on download-url when distribution is disabled for that file
	if (res.status === 403) return null;
	if (res.status === 401) {
		throw new Error('CurseForge rejected the API key. Check it in Settings.');
	}
	if (res.status === 429) {
		throw new Error('CurseForge is rate limiting requests, try again shortly');
	}
	if (!res.ok) throw new Error(`CurseForge responded ${res.status}`);
	const { data } = (await res.json()) as { data: string | null };
	return data || null;
}

const CLASS_SEGMENT: Record<number, string> = {
	[CF_CLASS.mods]: 'mc-mods',
	[CF_CLASS.modpacks]: 'modpacks',
	[CF_CLASS.resourcePacks]: 'texture-packs',
	[CF_CLASS.plugins]: 'bukkit-plugins'
};

/** Web URL where a user can manually download a file whose third-party download is disabled. */
export function manualDownloadUrl(slug: string, fileId: number, classId?: number): string {
	const section = (classId && CLASS_SEGMENT[classId]) || 'mc-mods';
	return `https://www.curseforge.com/minecraft/${section}/${encodeURIComponent(slug)}/download/${fileId}`;
}
