/**
 * CurseForge modpack zip reader (`manifest.json` + `overrides/`).
 * Translates a CurseForge modpack into the panel's `Mrpack` representation plus a list of any
 * files whose third-party downloads are disabled (`blocked`) and CurseForge tracking metadata.
 */
import { isAbsolute } from 'node:path';

import type { Loader } from '#lib/server/loaders.js';

import { curseforgeSha1, validateCurseForgeFileName } from '#lib/mods/server/curseforge-mods.js';
import { safeEntryName } from '#lib/safe-entry-name.js';
import * as curseforge from '#lib/server/curseforge.js';
import { CF_CLASS, type CurseForgeFile, type CurseForgeMod } from '#lib/server/curseforge.js';
import { extractZip, Zip, type ZipEntry } from '#lib/server/zip.js';

import type { IndexFile, Mrpack, PackFields } from './mrpack';
import type { PendingFile } from './pending-files';

const MAX_MANIFEST_BYTES = 8 * 1024 * 1024;
const MAX_EXTRACT_BYTES = 4 * 1024 * 1024 * 1024;
const MAX_FILE_BYTES = 1024 * 1024 * 1024;

type CfManifest = {
	minecraft: {
		version: string;
		modLoaders?: { id: string; primary?: boolean }[];
	};
	manifestType?: string;
	manifestVersion?: number;
	name: string;
	version?: string;
	author?: string;
	files?: { projectID: number; fileID: number; required?: boolean }[];
	overrides?: string;
};

export type CfTrackedMod = {
	projectId: string;
	fileId: string;
	title: string;
	iconUrl: string | null;
	projectUrl: string | null;
	versionNumber: string;
	fingerprint: number;
};

export type ResolvedCfPack = {
	mrpack: Mrpack;
	blocked: PendingFile[];
	/** CurseForge metadata keyed by relative path (e.g. `mods/jei.jar`) for installed_mods tracking */
	tracked: Map<string, CfTrackedMod>;
};

export type CfPackSource = Pick<typeof curseforge, 'getFiles' | 'getMods'>;

const LOADER_PREFIX: [string, Loader][] = [
	['neoforge-', 'neoforge'],
	['forge-', 'forge'],
	['fabric-', 'fabric'],
	['quilt-', 'quilt']
];

export function parseCfLoader(id: string): { loader: Loader; loaderVersion: string } | null {
	const lower = id.toLowerCase();
	for (const [prefix, loader] of LOADER_PREFIX) {
		if (lower.startsWith(prefix)) {
			const loaderVersion = id.slice(prefix.length).trim();
			if (loaderVersion) return { loader, loaderVersion };
		}
	}
	return null;
}

const CF_CLASS_SHADERS = 6552;
const CF_CLASS_DATAPACKS = 6945;

function folderForClass(classId?: number, fileName?: string): string {
	if (classId === CF_CLASS.resourcePacks) return 'resourcepacks';
	if (classId === CF_CLASS.plugins) return 'plugins';
	if (classId === CF_CLASS_SHADERS) return 'shaderpacks';
	if (classId === CF_CLASS_DATAPACKS) return 'datapacks';
	if (fileName && fileName.toLowerCase().endsWith('.zip')) return 'resourcepacks';
	return 'mods';
}

function readOverrides(zip: Zip, folder: string) {
	const prefix = `${folder.replaceAll('\\', '/').replace(/^\/+|\/+$/g, '')}/`;
	const found = new Map<string, ZipEntry>();
	let total = 0;
	for (const entry of zip.entries) {
		const name = entry.name.replaceAll('\\', '/');
		if (entry.isDir || !name.startsWith(prefix)) continue;
		if (entry.size > MAX_FILE_BYTES) throw new Error(`${entry.name} is too large`);
		total += entry.size;
		if (total > MAX_EXTRACT_BYTES) throw new Error('The modpack unpacks to too much data');
		const rel = name.slice(prefix.length);
		const safe = safeEntryName(rel);
		if (isAbsolute(rel) || !safe) throw new Error(`Refusing unsafe path "${rel}"`);
		found.set(safe, entry);
	}
	return found;
}

export function readCfManifest(bytes: Uint8Array) {
	const zip = new Zip(bytes);
	const entry = zip.find('manifest.json');
	if (!entry) throw new Error('This is not a CurseForge modpack (manifest.json is missing)');
	if (entry.size > MAX_MANIFEST_BYTES) throw new Error('The modpack manifest is too large');
	const text = new TextDecoder().decode(zip.read(entry)).replace(/^\uFEFF/, '');
	const manifest = JSON.parse(text) as CfManifest;
	if (!manifest.minecraft?.version || !manifest.name)
		throw new Error('The CurseForge modpack manifest is incomplete');

	const primary =
		manifest.minecraft.modLoaders?.find((l) => l.primary) ?? manifest.minecraft.modLoaders?.[0];
	const parsed = primary ? parseCfLoader(primary.id) : null;
	const overridesFolder = manifest.overrides?.trim() || 'overrides';
	const overrides = readOverrides(zip, overridesFolder);

	return {
		manifest,
		loader: parsed?.loader ?? ('vanilla' as Loader),
		loaderVersion: parsed?.loaderVersion ?? null,
		overrides,
		read: (e: ZipEntry) => zip.read(e)
	};
}

/**
 * Reads a CurseForge modpack zip and resolves all listed mod/resource-pack files via CurseForge's
 * batch endpoints, separating downloadable files from third-party-blocked files.
 */
export async function resolveCfPack(
	bytes: Uint8Array,
	source: CfPackSource = curseforge
): Promise<ResolvedCfPack> {
	const { manifest, loader, loaderVersion, overrides, read } = readCfManifest(bytes);
	const entries = (manifest.files ?? []).filter((f) => f.required !== false);

	const fileIds = entries.map((e) => e.fileID);
	const modIds = entries.map((e) => e.projectID);

	const [cfFiles, cfMods] = await Promise.all([
		fileIds.length ? source.getFiles(fileIds) : Promise.resolve<CurseForgeFile[]>([]),
		modIds.length ? source.getMods(modIds) : Promise.resolve<CurseForgeMod[]>([])
	]);
	const fileById = new Map(cfFiles.map((f) => [f.id, f]));
	const modById = new Map(cfMods.map((m) => [m.id, m]));

	const files: IndexFile[] = [];
	const blocked: PendingFile[] = [];
	const tracked = new Map<string, CfTrackedMod>();

	for (const entry of entries) {
		const cfFile = fileById.get(entry.fileID);
		if (!cfFile) continue;
		const cfMod = modById.get(entry.projectID);
		const folder = folderForClass(cfMod?.classId, cfFile.fileName);
		const ext = cfFile.fileName.toLowerCase().endsWith('.zip') ? '.zip' : '.jar';
		const filename = validateCurseForgeFileName(cfFile, ext);
		const path = `${folder}/${filename}`;
		const sha1 = curseforgeSha1(cfFile)?.toLowerCase();
		const title = cfMod?.name ?? filename;
		const versionNumber = cfFile.displayName || cfFile.fileName;
		const iconUrl = cfMod?.logo?.thumbnailUrl ?? cfMod?.logo?.url ?? null;
		const projectUrl = cfMod?.links?.websiteUrl ?? null;

		if (cfFile.downloadUrl) {
			files.push({
				path,
				hashes: sha1 ? { sha1 } : {},
				downloads: [cfFile.downloadUrl],
				fileSize: cfFile.fileLength
			});
			tracked.set(path, {
				projectId: String(entry.projectID),
				fileId: String(cfFile.id),
				title,
				iconUrl,
				projectUrl,
				versionNumber,
				fingerprint: cfFile.fileFingerprint
			});
		} else {
			blocked.push({
				projectId: String(entry.projectID),
				fileId: String(cfFile.id),
				title,
				fileName: filename,
				path,
				manualUrl: cfMod
					? curseforge.manualDownloadUrl(cfMod.slug, cfFile.id, cfMod.classId)
					: 'https://www.curseforge.com/minecraft/mc-mods',
				fingerprint: cfFile.fileFingerprint,
				sha1: sha1 ?? null,
				projectUrl,
				iconUrl,
				versionNumber
			});
		}
	}

	const mrpack: Mrpack = {
		name: manifest.name,
		summary: '',
		versionNumber: manifest.version ?? '1.0.0',
		mcVersion: manifest.minecraft.version,
		loader,
		loaderVersion,
		files,
		overrides,
		configs: (folders) => {
			if (!folders.includes('overrides')) return new Map();
			return new Map([...overrides].map(([rel, e]) => [`overrides/${rel}`, e]));
		},
		read
	};

	return { mrpack, blocked, tracked };
}

const SKIP_ROOT_FILES = new Set([
	'eula.txt',
	'user_jvm_args.txt',
	'server.jar',
	'run.sh',
	'run.bat',
	'start.sh',
	'start.bat',
	'variables.txt'
]);

const SKIP_ROOT_PATTERNS = [
	/\.(sh|bat|cmd|ps1)$/i,
	/installer.*\.jar$/i,
	/^(fabric-server|minecraft_server|forge-|neoforge-).*\.jar$/i
];

function shouldSkipServerPackEntry(rel: string): boolean {
	if (rel.startsWith('libraries/')) return true;
	if (rel.includes('/')) return false;
	const lower = rel.toLowerCase();
	if (SKIP_ROOT_FILES.has(lower)) return true;
	return SKIP_ROOT_PATTERNS.some((re) => re.test(rel));
}

function detectWrapper(allNames: string[]): string {
	const firstSegments = new Set(
		allNames.map((raw) => {
			const name = raw.replaceAll('\\', '/').replace(/^\/+/, '');
			return name.includes('/') ? name.split('/')[0] : '';
		})
	);
	const only = [...firstSegments][0];
	return firstSegments.size === 1 && only && !only.includes('.') ? `${only}/` : '';
}

/**
 * Streams an official CurseForge Server Pack zip straight from disk into `destination` without
 * loading the archive into RAM. Strips any single top-level wrapper folder and omits launcher
 * scripts / `libraries/` owned by the panel. Returns `{ files, hashes }` (SHA-1 per extracted file).
 */
export async function extractCfServerPack(
	zipPath: string,
	destination: string,
	onProgress?: (done: number, total: number) => void
) {
	let wrapper: string | null = null;
	return extractZip(zipPath, destination, {
		overwrite: true,
		onProgress,
		map: (entryName, allNames) => {
			if (wrapper === null) wrapper = detectWrapper(allNames);
			const normalized = entryName.replaceAll('\\', '/').replace(/^\/+/, '');
			const rel =
				wrapper && normalized.startsWith(wrapper) ? normalized.slice(wrapper.length) : normalized;
			if (!rel || rel.endsWith('/')) return null;
			if (shouldSkipServerPackEntry(rel)) return null;
			return rel;
		}
	});
}

/**
 * Reads an official CurseForge Server Pack zip (bundled `mods/`, `config/`, etc.), stripping any
 * single top-level wrapper folder and omitting launcher scripts / `libraries/` owned by the panel.
 * Returns `null` if the zip is actually a `manifest.json` pack so the caller can resolve it instead.
 */
export function readCfServerPack(bytes: Uint8Array, meta: PackFields): Mrpack | null {
	const zip = new Zip(bytes);
	const files = zip.entries.filter((e) => !e.isDir);
	if (!files.length) throw new Error('The CurseForge server pack is empty');

	const normalized = files.map((e) => ({
		entry: e,
		name: e.name.replaceAll('\\', '/').replace(/^\/+/, '')
	}));

	// Many CurseForge server packs wrap everything in a single folder like `PackName-Server/`
	const firstSegments = new Set(
		normalized.map((item) => (item.name.includes('/') ? item.name.split('/')[0] : ''))
	);
	const wrapper =
		firstSegments.size === 1 && ![...firstSegments][0].includes('.') && [...firstSegments][0] !== ''
			? `${[...firstSegments][0]}/`
			: '';

	const overrides = new Map<string, ZipEntry>();
	let total = 0;

	for (const { entry, name } of normalized) {
		const rel = wrapper && name.startsWith(wrapper) ? name.slice(wrapper.length) : name;
		if (!rel) continue;
		if (rel === 'manifest.json') return null;
		if (shouldSkipServerPackEntry(rel)) continue;
		if (entry.size > MAX_FILE_BYTES) throw new Error(`${rel} is too large`);
		total += entry.size;
		if (total > MAX_EXTRACT_BYTES) throw new Error('The server pack unpacks to too much data');
		const safe = safeEntryName(rel);
		if (isAbsolute(rel) || !safe) throw new Error(`Refusing unsafe path "${rel}"`);
		overrides.set(safe, entry);
	}

	return {
		...meta,
		files: [],
		overrides,
		configs: (folders) => {
			if (!folders.includes('overrides')) return new Map();
			return new Map([...overrides].map(([rel, e]) => [`overrides/${rel}`, e]));
		},
		read: (e) => zip.read(e)
	};
}
