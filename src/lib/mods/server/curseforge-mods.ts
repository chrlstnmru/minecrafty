/**
 * CurseForge adapter for instance mods, plugins, and resource packs.
 * Translates ModTarget rules (loader fallback, MC version, plugin class) into CurseForge API calls
 * and normalizes results into the same catalog shape used by the UI.
 */
import { basename } from 'node:path';

import type { BlockedCurseForgeFile } from '#lib/mods/curseforge-blocked.js';

import * as curseforge from '#lib/server/curseforge.js';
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

import type { ModTarget } from './mod-target';

export type CurseForgeSource = Pick<
	typeof curseforge,
	'searchMods' | 'getModFiles' | 'getModFile' | 'getMods' | 'getFileDownloadUrl'
>;

export type PlannedCurseForge = { file: CurseForgeFile; dependencyOf: string | null };

const LOADER_ID: Record<string, number> = {
	forge: CF_LOADER.forge,
	fabric: CF_LOADER.fabric,
	quilt: CF_LOADER.quilt,
	neoforge: CF_LOADER.neoforge
};

export function curseforgeClassId(target: ModTarget): number {
	if (target.kind === 'resourcepack') return CF_CLASS.resourcePacks;
	return target.plugins ? CF_CLASS.plugins : CF_CLASS.mods;
}

export function curseforgeLoaderTypes(target: ModTarget): number[] {
	if (target.kind === 'resourcepack' || target.plugins) return [];
	return target.loaders.map((l) => LOADER_ID[l]).filter((id): id is number => id !== undefined);
}

export function parseCurseForgeId(id: string): number {
	const num = Number(id);
	if (!Number.isInteger(num) || num <= 0) throw new Error(`Invalid CurseForge id "${id}"`);
	return num;
}

const releaseTypeName = (type: number): 'release' | 'beta' | 'alpha' =>
	type === CF_RELEASE.release ? 'release' : type === CF_RELEASE.beta ? 'beta' : 'alpha';

/** One CurseForge file as the version pickers show it. */
export const curseforgeVersionChoice = (f: CurseForgeFile) => ({
	id: String(f.id),
	versionNumber: f.displayName || f.fileName,
	versionType: releaseTypeName(f.releaseType),
	publishedAt: f.fileDate
});

/** Prefers a stable release over betas and alphas; files arrive newest first. */
const pickCurseForgeVersion = (files: CurseForgeFile[]) =>
	files.find((f) => f.releaseType === CF_RELEASE.release) ?? files[0];

/** Safe filename check for a CurseForge file before writing it to disk. */
export function validateCurseForgeFileName(
	file: CurseForgeFile,
	extension: string | null = '.jar'
) {
	if (extension === null) return file.fileName;
	const name = basename(file.fileName);
	if (name !== file.fileName || name.startsWith('.') || !name.toLowerCase().endsWith(extension))
		throw new Error(`Refusing unexpected file name "${file.fileName}"`);
	return name;
}

export function curseforgeSha1(file: CurseForgeFile): string | undefined {
	return file.hashes.find((h) => h.algo === CF_HASH_ALGO.sha1)?.value;
}

const toHit = (m: CurseForgeMod) => ({
	project_id: String(m.id),
	slug: m.slug,
	title: m.name,
	description: m.summary,
	icon_url: m.logo?.thumbnailUrl ?? m.logo?.url ?? null,
	author: m.authors[0]?.name ?? 'Unknown',
	downloads: m.downloadCount,
	categories: m.categories.map((c) => c.slug),
	client_side: null as string | null,
	server_side: null as string | null
});

const MAX_CF_PAGE_SIZE = 50;

export async function searchCurseForge(
	target: ModTarget,
	query: string,
	limit: number,
	source: Pick<CurseForgeSource, 'searchMods'> = curseforge
) {
	const modLoaderTypes = curseforgeLoaderTypes(target);
	const base = {
		query,
		classId: curseforgeClassId(target),
		gameVersion: target.mcVersion,
		modLoaderTypes: modLoaderTypes.length ? modLoaderTypes : undefined
	};
	// CurseForge rejects pageSize > 50 with HTTP 400, so larger limits paginate across pages of 50
	const hits: ReturnType<typeof toHit>[] = [];
	let total = 0;
	for (let index = 0; index < limit; index += MAX_CF_PAGE_SIZE) {
		const pageSize = Math.min(MAX_CF_PAGE_SIZE, limit - index);
		const res = await source.searchMods({ ...base, index, pageSize });
		total = res.pagination.totalCount;
		hits.push(...res.data.map(toHit));
		if (hits.length >= total || res.data.length < pageSize) break;
	}
	return { hits, total };
}

/** Every file of a CurseForge project compatible with this target, newest first. */
export async function compatibleCurseForgeFiles(
	target: ModTarget,
	projectId: string,
	source: Pick<CurseForgeSource, 'getModFiles'> = curseforge
): Promise<CurseForgeFile[]> {
	const modId = parseCurseForgeId(projectId);
	const loaders = curseforgeLoaderTypes(target);
	if (loaders.length <= 1) {
		const res = await source.getModFiles(modId, {
			gameVersion: target.mcVersion,
			modLoaderType: loaders[0]
		});
		return [...res.data].sort((a, b) => b.fileDate.localeCompare(a.fileDate));
	}

	const pages = await Promise.all(
		loaders.map((modLoaderType) =>
			source.getModFiles(modId, { gameVersion: target.mcVersion, modLoaderType })
		)
	);
	const byId = new Map<number, CurseForgeFile>();
	for (const page of pages) {
		for (const file of page.data) byId.set(file.id, file);
	}
	return [...byId.values()].sort((a, b) => b.fileDate.localeCompare(a.fileDate));
}

const noVersionMessage = (target: ModTarget) =>
	target.kind === 'resourcepack'
		? `No version for Minecraft ${target.mcVersion} was found`
		: `No ${target.loader} version for Minecraft ${target.mcVersion} was found`;

const incompatibleVersionMessage = (target: ModTarget) =>
	target.kind === 'resourcepack'
		? `That version is not for Minecraft ${target.mcVersion}`
		: `That version does not run on ${target.loader} ${target.mcVersion}`;

export async function resolveCurseForgeFile(
	target: ModTarget,
	projectId: string,
	versionId?: string,
	source: Pick<CurseForgeSource, 'getModFiles'> = curseforge
): Promise<CurseForgeFile> {
	const files = await compatibleCurseForgeFiles(target, projectId, source);
	const file = versionId
		? files.find((f) => String(f.id) === versionId)
		: pickCurseForgeVersion(files);
	if (!file)
		throw new Error(versionId ? incompatibleVersionMessage(target) : noVersionMessage(target));
	return file;
}

/**
 * Plans which CurseForge files to install: the project plus every required dependency not yet in
 * `have`. A dependency with no compatible file is skipped; the root project with none throws.
 */
export async function planCurseForgeMods(
	target: ModTarget,
	have: ReadonlySet<string>,
	projectId: string,
	opts: {
		root?: CurseForgeFile;
		source?: Pick<CurseForgeSource, 'getModFiles'>;
	} = {}
) {
	const { root, source = curseforge } = opts;
	const present = new Set(have);
	if (root) present.delete(projectId);
	const planned = new Map<string, PlannedCurseForge>();
	const skipped: string[] = [];
	const queue: { projectId: string; file?: CurseForgeFile; parent: string | null }[] = [
		{ projectId, file: root, parent: null }
	];

	while (queue.length) {
		const next = queue.shift()!;
		if (present.has(next.projectId) || planned.has(next.projectId)) continue;

		const file =
			next.file ??
			pickCurseForgeVersion(await compatibleCurseForgeFiles(target, next.projectId, source));
		if (!file) {
			if (!next.parent) throw new Error(noVersionMessage(target));
			skipped.push(next.projectId);
			continue;
		}
		planned.set(next.projectId, { file, dependencyOf: next.parent });
		for (const dep of file.dependencies) {
			if (dep.relationType === CF_RELATION.required) {
				queue.push({ projectId: String(dep.modId), parent: next.projectId });
			}
		}
	}
	return { planned, skipped };
}

/** Finds newer stable releases for installed CurseForge mods on this target. */
export async function checkCurseForgeUpdates(
	target: ModTarget,
	rows: { id: number; projectId: string; versionId: string }[],
	source: Pick<CurseForgeSource, 'getModFiles'> = curseforge
) {
	if (!rows.length) return [];
	const results = await Promise.all(
		rows.map(async (row) => {
			const files = await compatibleCurseForgeFiles(target, row.projectId, source);
			// betas and alphas are never offered as updates
			const newest = files.find((f) => f.releaseType === CF_RELEASE.release);
			if (!newest || String(newest.id) === row.versionId) return null;
			return {
				modId: row.id,
				versionId: String(newest.id),
				versionNumber: newest.displayName || newest.fileName
			};
		})
	);
	return results.filter((u): u is NonNullable<typeof u> => u !== null);
}

export type SuppliedUpload = { name: string; bytes: Uint8Array };

/**
 * Matches manually uploaded CurseForge jars against the blocked files required for an install or
 * update, verifying each file by SHA-1 or Murmur2 fingerprint.
 */
export function matchSuppliedFiles(
	expected: BlockedCurseForgeFile[],
	uploads: SuppliedUpload[]
): Map<string, Uint8Array> {
	const matched = new Map<string, Uint8Array>();
	const remaining = new Map(expected.map((f) => [f.projectId, f]));

	for (const upload of uploads) {
		const sha1 = new Bun.CryptoHasher('sha1').update(upload.bytes).digest('hex');
		const fingerprint = curseforgeFingerprint(upload.bytes);
		const found = [...remaining.values()].find(
			(item) => (item.sha1 && item.sha1.toLowerCase() === sha1) || item.fingerprint === fingerprint
		);
		if (!found) {
			throw new Error(
				`${upload.name} does not match any of the required CurseForge files. Make sure you downloaded the exact version linked.`
			);
		}
		matched.set(found.projectId, upload.bytes);
		remaining.delete(found.projectId);
	}

	if (remaining.size) {
		const missing = [...remaining.values()].map((f) => f.fileName).join(', ');
		throw new Error(`Still missing required files: ${missing}`);
	}
	return matched;
}
