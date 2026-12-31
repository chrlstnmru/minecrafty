import { and, eq, isNotNull, isNull, or } from 'drizzle-orm';
import { mkdirSync, readdirSync, rmSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';

import type { ModSource } from '#lib/schemas/common.js';
import type { Loader } from '#lib/server/loaders.js';

import { sha1 } from '#lib/files/server/change-set.js';
import {
	curseforgeSha1,
	curseforgeVersionChoice,
	parseCurseForgeId
} from '#lib/mods/server/curseforge-mods.js';
import { addNewMods, modRow } from '#lib/mods/server/installed-mods.js';
import { versionChoice } from '#lib/mods/server/mod-target.js';
import { dataDir } from '#lib/server/config.js';
import * as curseforge from '#lib/server/curseforge.js';
import { CF_CLASS } from '#lib/server/curseforge.js';
import { db } from '#lib/server/db/index.js';
import { instances } from '#lib/server/db/schema.js';
import { downloadFile } from '#lib/server/download.js';
import * as jobs from '#lib/server/instance-jobs.js';
import { installBase, insertInstance, serverDir, type NewInstance } from '#lib/server/instances.js';
import * as modrinth from '#lib/server/modrinth.js';
import { curseforgeFingerprint } from '#lib/server/murmur2.js';

import { extractCfServerPack, readCfManifest, resolveCfPack, type CfTrackedMod } from './cfpack';
import { writeManifest } from './modpack-manifest';
import { readMrpack, safeJoin, type IndexFile, type Mrpack } from './mrpack';
import { writePendingFiles, type PendingFile } from './pending-files';

// Modpacks from Modrinth and CurseForge: finding them, fetching a version's pack archive, and
// making an instance from a pack (a Modrinth/CurseForge one, or a builder pack read the same way).

const MAX_PACK_BYTES = 600 * 1024 * 1024;
const MAX_SERVER_PACK_BYTES = 2 * 1024 * 1024 * 1024;
const DOWNLOAD_CONCURRENCY = 6;

// the hosts allowed for modpack downloads (Modrinth .mrpack allowlist + CurseForge CDNs)
const ALLOWED_HOSTS = new Set([
	'cdn.modrinth.com',
	'github.com',
	'raw.githubusercontent.com',
	'gitlab.com',
	'edge.forgecdn.net',
	'mediafilez.forgecdn.net'
]);

export type ModpackSummary = {
	projectId: string;
	versionId: string;
	name: string;
	/** the pack's icon on Modrinth or CurseForge */
	iconUrl: string | null;
	summary: string;
	versionNumber: string;
	mcVersion: string;
	loader: Loader;
	loaderVersion: string | null;
	/** files that will be downloaded for the server */
	files: number;
	/** of those, the ones the pack marks as not running on a server */
	clientOnly: number;
	downloadBytes: number;
	/** files copied straight from the pack (configs, scripts, ...) */
	overrides: number;
	/** CurseForge files with third-party downloads disabled that will need manual upload */
	blockedCount?: number;
	/** true when using an official CurseForge Server Pack zip (server jars bundled, 0 manual uploads) */
	serverPack?: boolean;
};

type CurseForgeServerPackRef = {
	fileId: number;
	url: string;
	sha1?: string;
	fileLength: number;
};

export type LoadedPack = {
	summary: ModpackSummary;
	mrpack: Mrpack;
	blocked?: PendingFile[];
	curseforgeTracked?: Map<string, CfTrackedMod>;
	curseforgeServerPack?: CurseForgeServerPackRef;
};

/** What a pack is, for the pages: the counts come from the pack, the names from where it was found. */
export function summarize(
	mrpack: Mrpack,
	origin: Pick<ModpackSummary, 'projectId' | 'versionId' | 'versionNumber' | 'name' | 'iconUrl'>
): ModpackSummary {
	return {
		...origin,
		summary: mrpack.summary,
		mcVersion: mrpack.mcVersion,
		loader: mrpack.loader,
		loaderVersion: mrpack.loaderVersion,
		files: mrpack.files.length,
		clientOnly: mrpack.files.filter((f) => f.env?.server === 'unsupported').length,
		downloadBytes: mrpack.files.reduce((sum, f) => sum + (f.fileSize ?? 0), 0),
		overrides: mrpack.overrides.size
	};
}

const cacheDir = join(dataDir, 'tmp', 'modpacks');

const CACHE_MAX_AGE_MS = 24 * 60 * 60 * 1000;

/** Drops cached packs nobody asked for in a day, so the cache cannot grow without bound. */
function pruneCache() {
	try {
		for (const name of readdirSync(cacheDir)) {
			const path = join(cacheDir, name);
			if (Date.now() - statSync(path).mtimeMs > CACHE_MAX_AGE_MS) rmSync(path, { force: true });
		}
	} catch {
		// no cache yet
	}
}

/** Downloads the version's .mrpack (kept in a cache so previewing then importing downloads it once). */
async function fetchPack(versionId: string) {
	const version = await modrinth.getVersion(versionId);
	const file = version.files.find((f) => f.filename.endsWith('.mrpack'));
	if (!file) throw new Error('This version is not a modpack');
	if (file.size > MAX_PACK_BYTES)
		throw new Error(`The modpack is too large (limit ${MAX_PACK_BYTES / 1024 / 1024} MB)`);

	pruneCache();
	mkdirSync(cacheDir, { recursive: true });
	const path = join(cacheDir, `${file.hashes.sha512}.mrpack`);
	if (!(await Bun.file(path).exists()))
		await downloadFile(path, {
			url: file.url,
			hash: { algo: 'sha512', value: file.hashes.sha512 }
		});
	return { version, path };
}

/**
 * The pack's name and icon on Modrinth. The index's own `name` is whatever the author typed into
 * their build tool, and for some packs it is just the version number.
 */
export async function projectInfo(projectId: string, fallbackName: string) {
	try {
		const project = (await modrinth.getProjects([projectId]))[0];
		return { name: project?.title || fallbackName, iconUrl: project?.icon_url ?? null };
	} catch {
		return { name: fallbackName, iconUrl: null };
	}
}

export async function loadModpack(versionId: string): Promise<LoadedPack> {
	const { version, path } = await fetchPack(versionId);
	const mrpack = readMrpack(new Uint8Array(await Bun.file(path).arrayBuffer()));
	const info = await projectInfo(version.project_id, mrpack.name);
	return {
		mrpack,
		summary: summarize(mrpack, {
			projectId: version.project_id,
			versionId: version.id,
			versionNumber: mrpack.versionNumber,
			name: info.name,
			iconUrl: info.iconUrl
		})
	};
}

export async function loadCurseForgeModpack(
	projectId: string,
	versionId: string
): Promise<LoadedPack> {
	const modId = parseCurseForgeId(projectId);
	const fileId = parseCurseForgeId(versionId);
	const [mod, file] = await Promise.all([
		curseforge.getMod(modId),
		curseforge.getModFile(modId, fileId)
	]);
	if (file.fileLength > MAX_PACK_BYTES)
		throw new Error(`The modpack is too large (limit ${MAX_PACK_BYTES / 1024 / 1024} MB)`);

	const url = file.downloadUrl ?? (await curseforge.getFileDownloadUrl(modId, fileId));
	if (!url) {
		throw new Error(
			'This CurseForge modpack has third-party downloads disabled by its author and cannot be downloaded automatically.'
		);
	}

	pruneCache();
	mkdirSync(cacheDir, { recursive: true });
	const path = join(cacheDir, `cf-${fileId}.zip`);
	const sha1Hash = curseforgeSha1(file)?.toLowerCase();
	if (!(await Bun.file(path).exists())) {
		await downloadFile(path, {
			url,
			hash: sha1Hash ? { algo: 'sha1', value: sha1Hash } : undefined
		});
	}

	const bytes = new Uint8Array(await Bun.file(path).arrayBuffer());

	// Prefer the official CurseForge Server Pack when published: only fetch its metadata here so
	// preview stays instant and low-RAM; the actual archive downloads & streams in the background.
	if (file.serverPackFileId) {
		try {
			const serverFile = await curseforge.getModFile(modId, file.serverPackFileId);
			const serverUrl =
				serverFile.downloadUrl ??
				(await curseforge.getFileDownloadUrl(modId, file.serverPackFileId));
			if (serverUrl && serverFile.fileLength <= MAX_SERVER_PACK_BYTES) {
				const clientMeta = readCfManifest(bytes);
				const name = mod.name || clientMeta.manifest.name;
				const versionNumber = file.displayName || clientMeta.manifest.version || '1.0.0';
				const mrpack: Mrpack = {
					name,
					summary: '',
					versionNumber,
					mcVersion: clientMeta.manifest.minecraft.version,
					loader: clientMeta.loader,
					loaderVersion: clientMeta.loaderVersion,
					files: [],
					overrides: new Map(),
					configs: () => new Map(),
					read: () => new Uint8Array()
				};
				return {
					mrpack,
					blocked: [],
					curseforgeServerPack: {
						fileId: serverFile.id,
						url: serverUrl,
						sha1: curseforgeSha1(serverFile)?.toLowerCase(),
						fileLength: serverFile.fileLength
					},
					summary: {
						...summarize(mrpack, {
							projectId: String(mod.id),
							versionId: String(file.id),
							versionNumber,
							name,
							iconUrl: mod.logo?.thumbnailUrl ?? mod.logo?.url ?? null
						}),
						downloadBytes: serverFile.fileLength,
						blockedCount: 0,
						serverPack: true
					}
				};
			}
		} catch {
			// Fall back to resolving the client manifest if server pack metadata cannot be fetched
		}
	}

	const { mrpack, blocked, tracked } = await resolveCfPack(bytes);
	return {
		mrpack,
		blocked,
		curseforgeTracked: tracked,
		summary: {
			...summarize(mrpack, {
				projectId: String(mod.id),
				versionId: String(file.id),
				versionNumber: file.displayName || mrpack.versionNumber,
				name: mod.name || mrpack.name,
				iconUrl: mod.logo?.thumbnailUrl ?? mod.logo?.url ?? null
			}),
			blockedCount: blocked.length
		}
	};
}

export type ImportOptions = {
	source?: ModSource;
	projectId?: string;
	versionId: string;
	name: string;
	port: number;
	ramMaxMb: number;
	eulaAccepted: boolean;
};

/**
 * Creates the instance right away in an "installing" state and finishes the import in the
 * background (a pack can mean hundreds of downloads). Progress shows in the instance list.
 */
export async function startImport(opts: ImportOptions) {
	const source: ModSource = opts.source ?? 'modrinth';
	const pack =
		source === 'curseforge'
			? await loadCurseForgeModpack(opts.projectId ?? '', opts.versionId)
			: await loadModpack(opts.versionId);
	const { summary } = pack;
	return startImportLoaded(pack, opts, {
		packSource: source,
		packProjectId: summary.projectId,
		packVersionId: summary.versionId,
		packVersionNumber: summary.versionNumber,
		packName: summary.name,
		packIconUrl: summary.iconUrl
	});
}

/** The same, for a pack already in memory; `origin` is what the instance records about where it came from. */
export async function startImportLoaded(
	pack: LoadedPack,
	opts: Omit<ImportOptions, 'versionId' | 'source' | 'projectId'>,
	origin: Partial<NewInstance>,
	/** last step of the install, while it still holds the new instance */
	afterInstall?: (instanceId: number, progress: jobs.Report) => Promise<void>
) {
	if (!opts.eulaAccepted) throw new Error('You must accept the Minecraft EULA');
	const { summary } = pack;

	const row = insertInstance({
		name: opts.name,
		loader: summary.loader,
		mcVersion: summary.mcVersion,
		loaderVersion: summary.loaderVersion,
		port: opts.port,
		ramMinMb: Math.min(1024, opts.ramMaxMb),
		ramMaxMb: opts.ramMaxMb,
		jvmArgs: '',
		autoStart: false,
		eulaAccepted: true,
		...origin
	});
	const started = await jobs.start(
		row.id,
		'install',
		async (tools) => {
			const res = await finishImport(row, pack, tools);
			await afterInstall?.(row.id, tools.progress);
			return res;
		},
		{ what: 'modpack import' }
	);
	return started.row;
}

/** Records CurseForge pack mods directly from resolved metadata without extra fingerprint calls. */
export function trackCurseForgeMods(
	instanceId: number,
	files: IndexFile[],
	tracked: Map<string, CfTrackedMod>
) {
	const seen = new Set<string>();
	const rows: ReturnType<typeof modRow>[] = [];
	for (const file of files) {
		if (!/^(mods|plugins)\//.test(file.path) || !file.path.endsWith('.jar')) continue;
		const meta = tracked.get(file.path);
		if (!meta || seen.has(meta.projectId)) continue;
		seen.add(meta.projectId);
		rows.push(
			modRow({
				instanceId,
				source: 'curseforge',
				projectId: meta.projectId,
				version: { id: meta.fileId, version_number: meta.versionNumber },
				project: { title: meta.title, icon_url: meta.iconUrl },
				file: file.path,
				url: meta.projectUrl,
				hash: String(meta.fingerprint)
			})
		);
	}
	addNewMods(rows);
}

/** Best-effort Murmur2 fingerprint tracking for jars extracted from a CurseForge Server Pack. */
async function trackCurseForgeServerPackMods(instanceId: number, server: string) {
	const jarPaths: { rel: string; fp: number }[] = [];
	for (const folder of ['mods', 'plugins']) {
		const dir = join(server, folder);
		try {
			for (const name of readdirSync(dir)) {
				if (!name.toLowerCase().endsWith('.jar')) continue;
				const bytes = new Uint8Array(await Bun.file(join(dir, name)).arrayBuffer());
				jarPaths.push({ rel: `${folder}/${name}`, fp: curseforgeFingerprint(bytes) });
			}
		} catch {
			// folder does not exist
		}
	}
	if (!jarPaths.length) return;
	try {
		const { exactMatches } = await curseforge.getFingerprints(jarPaths.map((j) => j.fp));
		if (!exactMatches.length) return;
		const mods = new Map(
			(await curseforge.getMods(exactMatches.map((m) => m.id))).map((m) => [m.id, m])
		);
		const byFp = new Map(exactMatches.map((m) => [m.file.fileFingerprint, m]));
		const seen = new Set<string>();
		const rows: ReturnType<typeof modRow>[] = [];
		for (const { rel, fp } of jarPaths) {
			const match = byFp.get(fp);
			if (!match) continue;
			const projectId = String(match.id);
			if (seen.has(projectId)) continue;
			seen.add(projectId);
			const mod = mods.get(match.id);
			rows.push(
				modRow({
					instanceId,
					source: 'curseforge',
					projectId,
					version: {
						id: String(match.file.id),
						version_number: match.file.displayName || match.file.fileName
					},
					project: mod
						? { title: mod.name, icon_url: mod.logo?.thumbnailUrl ?? mod.logo?.url ?? null }
						: undefined,
					file: rel,
					url: mod?.links?.websiteUrl ?? null,
					hash: String(fp)
				})
			);
		}
		addNewMods(rows);
	} catch {
		// keep jars as local mods if CurseForge fingerprint lookup fails
	}
}

async function finishImport(
	row: typeof instances.$inferSelect,
	pack: LoadedPack,
	{ progress }: jobs.InstallTools
): Promise<jobs.InstallResult | void> {
	const server = serverDir(row.id);
	progress('Installing the server');
	await installBase(row, progress);

	if (pack.curseforgeServerPack) {
		const sp = pack.curseforgeServerPack;
		pruneCache();
		mkdirSync(cacheDir, { recursive: true });
		const serverZipPath = join(cacheDir, `cf-server-${sp.fileId}.zip`);
		if (!(await Bun.file(serverZipPath).exists())) {
			progress('Downloading server pack', { done: 0, total: sp.fileLength, bytes: true });
			await downloadFile(
				serverZipPath,
				{ url: sp.url, hash: sp.sha1 ? { algo: 'sha1', value: sp.sha1 } : undefined },
				(done, total) => progress('Downloading server pack', { done, total, bytes: true })
			);
		}
		progress('Extracting server pack');
		const { hashes } = await extractCfServerPack(serverZipPath, server, (done, total) =>
			progress('Extracting server pack', { done, total })
		);
		progress('Recording mods');
		await trackCurseForgeServerPackMods(row.id, server);
		writeManifest(row.id, { files: {}, overrides: hashes });
		return;
	}

	await downloadFiles(server, pack.mrpack.files, progress);

	progress('Copying configuration');
	const overrides = await extractOverrides(pack.mrpack, server);

	progress('Recording mods');
	if (pack.curseforgeTracked) {
		trackCurseForgeMods(row.id, pack.mrpack.files, pack.curseforgeTracked);
	} else {
		await trackMods(row.id, pack.mrpack.files);
	}
	writeManifest(row.id, {
		files: await packFileHashes(server, pack.mrpack.files),
		overrides
	});

	if (pack.blocked?.length) {
		writePendingFiles(row.id, { kind: 'install', files: pack.blocked });
		return {
			finalState: 'needs_files',
			installMessage: `${pack.blocked.length} CurseForge ${pack.blocked.length === 1 ? 'file needs' : 'files need'} manual upload`
		};
	}
}

export async function downloadFiles(server: string, files: IndexFile[], progress: jobs.Report) {
	let done = 0;
	const total = files.length;
	progress('Downloading mods', { done, total });

	const queue = [...files];
	const worker = async () => {
		for (let file = queue.shift(); file; file = queue.shift()) {
			const dest = safeJoin(server, file.path);
			mkdirSync(dirname(dest), { recursive: true });
			await downloadWithFallback(dest, file);
			progress('Downloading mods', { done: ++done, total });
		}
	};
	await Promise.all(Array.from({ length: Math.min(DOWNLOAD_CONCURRENCY, total) }, worker));
}

async function downloadWithFallback(dest: string, file: IndexFile) {
	const hash = file.hashes.sha512
		? ({ algo: 'sha512', value: file.hashes.sha512 } as const)
		: file.hashes.sha1
			? ({ algo: 'sha1', value: file.hashes.sha1 } as const)
			: undefined;
	if (!hash) throw new Error(`${file.path} has no checksum`);

	let lastError: unknown;
	for (const url of file.downloads) {
		const host = new URL(url).hostname;
		if (!ALLOWED_HOSTS.has(host)) {
			lastError = new Error(`Download host ${host} is not allowed for ${file.path}`);
			continue;
		}
		try {
			return await downloadFile(dest, { url, hash });
		} catch (e) {
			lastError = e;
		}
	}
	throw new Error(
		`Could not download ${file.path}: ${lastError instanceof Error ? lastError.message : 'no download URLs'}`
	);
}

/** Copies the pack's config files into the server folder; returns the SHA-1 of each. */
async function extractOverrides(mrpack: Mrpack, server: string) {
	const hashes: Record<string, string> = {};
	for (const [rel, entry] of mrpack.overrides) {
		const bytes = mrpack.read(entry);
		const dest = safeJoin(server, rel);
		mkdirSync(dirname(dest), { recursive: true });
		await Bun.write(dest, bytes);
		hashes[rel] = sha1(bytes);
	}
	return hashes;
}

/** SHA-1 of each file the pack installs, from the index or, when it lists none, from the file itself. */
export async function packFileHashes(server: string, files: IndexFile[]) {
	const hashes: Record<string, string> = {};
	for (const file of files)
		hashes[file.path] =
			file.hashes.sha1 ??
			sha1(new Uint8Array(await Bun.file(safeJoin(server, file.path)).arrayBuffer()));
	return hashes;
}

/** Records the pack's mods that Modrinth knows, so they show up (and can update) like any other. */
export async function trackMods(instanceId: number, files: IndexFile[]) {
	const jars = files.filter(
		(f) => /^(mods|plugins)\//.test(f.path) && f.path.endsWith('.jar') && f.hashes.sha512
	);
	if (!jars.length) return;

	const known = await modrinth.versionsByHashes(jars.map((f) => f.hashes.sha512!));
	const projects = new Map(
		(await modrinth.getProjects(Object.values(known).map((v) => v.project_id))).map((p) => [
			p.id,
			p
		])
	);

	const seen = new Set<string>();
	const rows: ReturnType<typeof modRow>[] = [];
	for (const file of jars) {
		const version = known[file.hashes.sha512!];
		if (!version || seen.has(version.project_id)) continue;
		seen.add(version.project_id);
		rows.push(
			modRow({
				instanceId,
				projectId: version.project_id,
				version,
				project: projects.get(version.project_id),
				file: file.path,
				hash: file.hashes.sha512!
			})
		);
	}
	addNewMods(rows);
}

const MAX_CF_PAGE_SIZE = 50;

export async function searchModpacks(query: string, limit: number, source: ModSource = 'modrinth') {
	if (source === 'curseforge') {
		const hits: {
			project_id: string;
			slug: string;
			title: string;
			description: string;
			icon_url: string | null;
			author: string;
			downloads: number;
			categories: string[];
			client_side: string | null;
			server_side: string | null;
		}[] = [];
		let total = 0;
		for (let index = 0; index < limit; index += MAX_CF_PAGE_SIZE) {
			const pageSize = Math.min(MAX_CF_PAGE_SIZE, limit - index);
			const res = await curseforge.searchMods({
				query,
				classId: CF_CLASS.modpacks,
				index,
				pageSize
			});
			total = res.pagination.totalCount;
			hits.push(
				...res.data.map((m) => ({
					project_id: String(m.id),
					slug: m.slug,
					title: m.name,
					description: m.summary,
					icon_url: m.logo?.thumbnailUrl ?? m.logo?.url ?? null,
					author: m.authors[0]?.name ?? 'Unknown',
					downloads: m.downloadCount,
					categories: m.categories.map((c) => c.slug),
					client_side: null,
					server_side: null
				}))
			);
			if (hits.length >= total || res.data.length < pageSize) break;
		}
		return { hits, total };
	}

	const res = await modrinth.searchProjects({
		query,
		loaders: [],
		type: 'modpack',
		limit
	});
	return { hits: res.hits, total: res.total_hits };
}

export type ModpackVersion = {
	id: string;
	versionNumber: string;
	versionType: 'release' | 'beta' | 'alpha';
	publishedAt: string;
	gameVersions: string[];
	loaders: string[];
};

const KNOWN_LOADERS = new Set(['fabric', 'quilt', 'forge', 'neoforge']);

/** All versions of a modpack, newest first. */
export async function listModpackVersions(
	projectId: string,
	source: ModSource = 'modrinth'
): Promise<ModpackVersion[]> {
	if (source === 'curseforge') {
		const res = await curseforge.getModFiles(parseCurseForgeId(projectId), { pageSize: 50 });
		return [...res.data]
			.sort((a, b) => b.fileDate.localeCompare(a.fileDate))
			.map((f) => {
				const loaders = f.gameVersions
					.map((g) => g.toLowerCase())
					.filter((g) => KNOWN_LOADERS.has(g));
				const gameVersions = f.gameVersions.filter((g) => /^\d+\.\d+/.test(g));
				return { ...curseforgeVersionChoice(f), gameVersions, loaders };
			});
	}
	return (await modrinth.listVersions(projectId, [])).map((v) => ({
		...versionChoice(v),
		gameVersions: v.game_versions,
		loaders: v.loaders
	}));
}

/** What importing this version would do, without creating anything. */
export async function previewModpack(
	versionId: string,
	source: ModSource = 'modrinth',
	projectId?: string
): Promise<ModpackSummary> {
	if (source === 'curseforge') {
		if (!projectId) throw new Error('Missing CurseForge project id');
		return (await loadCurseForgeModpack(projectId, versionId)).summary;
	}
	return (await loadModpack(versionId)).summary;
}

/** Fills in the icon of Modrinth modpack instances created before it was kept; returns how many it filled. */
export async function backfillPackIcons() {
	const missing = db
		.select()
		.from(instances)
		.where(
			and(
				isNotNull(instances.packProjectId),
				isNull(instances.packIconUrl),
				or(isNull(instances.packSource), eq(instances.packSource, 'modrinth'))
			)
		)
		.all();
	if (!missing.length) return 0;
	const projects = await modrinth.getProjects([...new Set(missing.map((i) => i.packProjectId!))]);
	let filled = 0;
	for (const row of missing) {
		const icon = projects.find((p) => p.id === row.packProjectId)?.icon_url;
		if (!icon) continue;
		db.update(instances).set({ packIconUrl: icon }).where(eq(instances.id, row.id)).run();
		filled++;
	}
	return filled;
}
