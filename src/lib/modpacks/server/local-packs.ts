import { and, count, desc, eq } from 'drizzle-orm';
import { cpSync, existsSync, mkdirSync, rmSync, statSync } from 'node:fs';
import { basename, join } from 'node:path';

import type { ModSource } from '#lib/schemas/common.js';

import { CONFIG_SIDES } from '#lib/config-sides.js';
import { isResourcePack, RESOURCE_PACKS } from '#lib/modpacks/pack-files.js';
import {
	compatibleCurseForgeFiles,
	curseforgeSha1,
	curseforgeVersionChoice,
	parseCurseForgeId,
	planCurseForgeMods,
	resolveCurseForgeFile,
	searchCurseForge,
	validateCurseForgeFileName
} from '#lib/mods/server/curseforge-mods.js';
import {
	compatibleVersions,
	modTarget,
	pickFile,
	pickVersion,
	planMods,
	resolveVersion,
	resourcePackTarget,
	searchTarget,
	versionChoice,
	type ModTarget
} from '#lib/mods/server/mod-target.js';
import { PACK_LOADERS, type PackLoader } from '#lib/pack-loaders.js';
import { dataDir } from '#lib/server/config.js';
import * as curseforge from '#lib/server/curseforge.js';
import { CF_RELEASE, type CurseForgeFile, type CurseForgeMod } from '#lib/server/curseforge.js';
import { db } from '#lib/server/db/index.js';
import { localPackFiles, localPacks } from '#lib/server/db/schema.js';
import { isKnownVersion, latestBuild, loaderBuilds } from '#lib/server/loaders.js';
import * as modrinth from '#lib/server/modrinth.js';

// Modpacks made in the builder: catalog CRUD, revisions, icon storage, pinned mods / resource
// packs / server pack, and Minecraft version migration. Config folder I/O lives in
// pack-configs.ts and .mrpack import/export + instance install live in pack-transfer.ts.

type LocalPack = typeof localPacks.$inferSelect;

export const packDir = (id: number) => join(dataDir, 'packs', String(id));

export const MAX_NAME = 60;
const MAX_ICON_BYTES = 2 * 1024 * 1024;

const ICON_TYPES = {
	png: 'image/png',
	jpg: 'image/jpeg',
	webp: 'image/webp'
} as const;
type IconExt = keyof typeof ICON_TYPES;

const getRow = (id: number) => db.select().from(localPacks).where(eq(localPacks.id, id)).get();

export function requirePack(id: number) {
	const pack = getRow(id);
	if (!pack) throw new Error('Pack not found');
	return pack;
}

/** Every change is a new revision, so an instance can say which one it was made from. */
export function bump(id: number) {
	const pack = requirePack(id);
	db.update(localPacks)
		.set({ revision: pack.revision + 1, updatedAt: new Date() })
		.where(eq(localPacks.id, id))
		.run();
}

/** The image's kind from its first bytes, not from a name or type the uploader chose. */
function sniffIcon(bytes: Uint8Array): IconExt | null {
	const starts = (...sig: number[]) => sig.every((b, i) => bytes[i] === b);
	if (starts(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a)) return 'png';
	if (starts(0xff, 0xd8, 0xff)) return 'jpg';
	if (
		starts(0x52, 0x49, 0x46, 0x46) &&
		bytes[8] === 0x57 &&
		bytes[9] === 0x45 &&
		bytes[10] === 0x42 &&
		bytes[11] === 0x50
	)
		return 'webp';
	return null;
}

/** The icon file on disk, if the pack has one. */
export function iconFile(packId: number) {
	for (const ext of Object.keys(ICON_TYPES) as IconExt[]) {
		const path = join(packDir(packId), `icon.${ext}`);
		if (existsSync(path)) return { path, type: ICON_TYPES[ext], mtime: statSync(path).mtimeMs };
	}
	return null;
}

/** Where the browser loads the icon from; it changes when the icon does, so a new one shows at once. */
export function iconUrlOf(packId: number) {
	const icon = iconFile(packId);
	return icon ? `/modpacks/${packId}/icon?v=${Math.round(icon.mtime)}` : null;
}

/** Stores a PNG, JPEG or WebP as the pack's icon (at most 2 MB), replacing the old one. */
export async function saveIcon(packId: number, bytes: Uint8Array) {
	requirePack(packId);
	if (bytes.length > MAX_ICON_BYTES) throw new Error('The image is too large (limit 2 MB)');
	const ext = sniffIcon(bytes);
	if (!ext) throw new Error('Use a PNG, JPEG or WebP image');
	mkdirSync(packDir(packId), { recursive: true });
	removeIconFiles(packId);
	await Bun.write(join(packDir(packId), `icon.${ext}`), bytes);
	bump(packId);
}

function removeIconFiles(packId: number) {
	for (const ext of Object.keys(ICON_TYPES))
		rmSync(join(packDir(packId), `icon.${ext}`), { force: true });
}

export function removeIcon(packId: number) {
	requirePack(packId);
	removeIconFiles(packId);
	bump(packId);
}

export function listPacks() {
	const counts = new Map(
		db
			.select({ packId: localPackFiles.packId, n: count() })
			.from(localPackFiles)
			.groupBy(localPackFiles.packId)
			.all()
			.map((r) => [r.packId, r.n])
	);
	return db
		.select()
		.from(localPacks)
		.orderBy(desc(localPacks.updatedAt), desc(localPacks.id))
		.all()
		.map((p) => ({ ...p, files: counts.get(p.id) ?? 0, iconUrl: iconUrlOf(p.id) }));
}

export function listFiles(packId: number) {
	return db
		.select()
		.from(localPackFiles)
		.where(eq(localPackFiles.packId, packId))
		.orderBy(localPackFiles.title)
		.all();
}

export function getPack(id: number) {
	const pack = requirePack(id);
	return { ...pack, files: listFiles(id), iconUrl: iconUrlOf(id) };
}

export const cleanName = (name: string) => {
	const trimmed = name.trim();
	if (!trimmed) throw new Error('Give the pack a name');
	if (trimmed.length > MAX_NAME) throw new Error(`The name can be at most ${MAX_NAME} characters`);
	return trimmed;
};

export async function createPack(input: {
	name: string;
	loader: PackLoader;
	mcVersion: string;
	description?: string;
}) {
	const name = cleanName(input.name);
	if (!PACK_LOADERS.includes(input.loader))
		throw new Error('Choose fabric, quilt, forge or neoforge');
	if (!(await isKnownVersion(input.loader, input.mcVersion)))
		throw new Error(`${input.loader} has no Minecraft ${input.mcVersion}`);
	const loaderVersion = (await latestBuild(input.loader, input.mcVersion)) ?? null;
	return db
		.insert(localPacks)
		.values({
			name,
			description: (input.description ?? '').trim(),
			loader: input.loader,
			loaderVersion,
			mcVersion: input.mcVersion
		})
		.returning()
		.get();
}

export function updatePack(id: number, change: { name?: string; description?: string }) {
	requirePack(id);
	const set: Partial<typeof localPacks.$inferInsert> = {};
	if (change.name !== undefined) set.name = cleanName(change.name);
	if (change.description !== undefined) set.description = change.description.trim().slice(0, 500);
	db.update(localPacks).set(set).where(eq(localPacks.id, id)).run();
	bump(id);
}

export function deletePack(id: number) {
	requirePack(id);
	db.delete(localPacks).where(eq(localPacks.id, id)).run();
	rmSync(packDir(id), { recursive: true, force: true });
}

export function duplicatePack(id: number) {
	const source = requirePack(id);
	return db.transaction((tx) => {
		const copy = tx
			.insert(localPacks)
			.values({
				name: cleanName(`${source.name} copy`.slice(0, MAX_NAME)),
				description: source.description,
				loader: source.loader,
				loaderVersion: source.loaderVersion,
				mcVersion: source.mcVersion,
				serverPackSource: source.serverPackSource,
				serverPackProjectId: source.serverPackProjectId,
				serverPackVersionId: source.serverPackVersionId,
				serverPackVersionNumber: source.serverPackVersionNumber,
				serverPackTitle: source.serverPackTitle,
				serverPackIconUrl: source.serverPackIconUrl
			})
			.returning()
			.get();
		for (const { id: _id, packId: _pack, ...file } of listFiles(id))
			tx.insert(localPackFiles)
				.values({ ...file, packId: copy.id })
				.run();
		for (const side of CONFIG_SIDES)
			if (existsSync(join(packDir(id), side)))
				cpSync(join(packDir(id), side), join(packDir(copy.id), side), { recursive: true });
		const icon = iconFile(id);
		if (icon) {
			mkdirSync(packDir(copy.id), { recursive: true });
			cpSync(icon.path, join(packDir(copy.id), basename(icon.path)));
		}
		return copy;
	});
}

/** Searches Modrinth or CurseForge for mods that run in this pack. */
export async function searchMods(
	packId: number,
	query: string,
	limit: number,
	source: ModSource = 'modrinth'
) {
	const target = modTarget(requirePack(packId));
	return source === 'curseforge'
		? searchCurseForge(target, query, limit)
		: searchTarget(target, query, limit);
}

export const sideOf = (value: string | null | undefined) =>
	value === 'required' || value === 'optional' || value === 'unsupported' ? value : null;

/** What to match for a file: resource packs have no loader of their own. */
const targetFor = (pack: LocalPack, file: { path: string }): ModTarget =>
	isResourcePack(file) ? resourcePackTarget(pack) : modTarget(pack);

const rowFor = (
	packId: number,
	version: modrinth.ModrinthVersion,
	project: modrinth.ModrinthProject | undefined,
	dependencyOf: string | null,
	folder: 'mods' | typeof RESOURCE_PACKS = 'mods'
): typeof localPackFiles.$inferInsert => {
	const resourcePack = folder === RESOURCE_PACKS;
	const file = pickFile(version, resourcePack ? '.zip' : '.jar');
	return {
		packId,
		source: 'modrinth',
		projectId: version.project_id,
		versionId: version.id,
		versionNumber: version.version_number,
		title: project?.title ?? version.project_id,
		iconUrl: project?.icon_url ?? null,
		path: `${folder}/${file.filename}`,
		downloads: JSON.stringify([file.url]),
		sha1: file.hashes.sha1,
		sha512: file.hashes.sha512,
		size: file.size,
		// a client resource pack is for players' launchers; a server never loads it
		clientSide: resourcePack ? 'required' : sideOf(project?.client_side),
		serverSide: resourcePack ? 'unsupported' : sideOf(project?.server_side),
		dependencyOf
	};
};

const cfRowFor = (
	packId: number,
	file: CurseForgeFile,
	project: CurseForgeMod | undefined,
	dependencyOf: string | null,
	folder: 'mods' | typeof RESOURCE_PACKS = 'mods'
): typeof localPackFiles.$inferInsert => {
	const resourcePack = folder === RESOURCE_PACKS;
	const filename = validateCurseForgeFileName(file, resourcePack ? '.zip' : '.jar');
	return {
		packId,
		source: 'curseforge',
		projectId: String(file.modId),
		versionId: String(file.id),
		versionNumber: file.displayName || file.fileName,
		title: project?.name ?? filename,
		iconUrl: project?.logo?.thumbnailUrl ?? project?.logo?.url ?? null,
		path: `${folder}/${filename}`,
		downloads: JSON.stringify(file.downloadUrl ? [file.downloadUrl] : []),
		sha1: curseforgeSha1(file)?.toLowerCase() ?? null,
		sha512: null,
		size: file.fileLength,
		clientSide: resourcePack ? 'required' : null,
		serverSide: resourcePack ? 'unsupported' : null,
		dependencyOf
	};
};

/** Which versions to add: the project plus every required dependency not in the pack yet. */
function plan(pack: LocalPack, projectId: string, root?: modrinth.ModrinthVersion) {
	return planMods(
		modTarget(pack),
		new Set(
			listFiles(pack.id).flatMap((f) =>
				f.source === 'modrinth' && f.projectId ? [f.projectId] : []
			)
		),
		projectId,
		{ root }
	);
}

/** Adds a mod, pinned to a version (the newest release when none is given), with its required dependencies. */
export async function addMod(
	packId: number,
	projectId: string,
	versionId?: string,
	source: ModSource = 'modrinth'
) {
	const pack = requirePack(packId);
	const existing = listFiles(packId);
	if (existing.some((f) => f.source === source && f.projectId === projectId))
		throw new Error('Already in the pack');

	if (source === 'curseforge') {
		const target = modTarget(pack);
		const chosen = versionId
			? await resolveCurseForgeFile(target, projectId, versionId)
			: undefined;
		const have = new Set(
			existing.flatMap((f) => (f.source === 'curseforge' && f.projectId ? [f.projectId] : []))
		);
		const { planned, skipped } = await planCurseForgeMods(target, have, projectId, {
			root: chosen
		});
		const modIds = [...planned.keys(), ...skipped].map(parseCurseForgeId);
		const projects = new Map((await curseforge.getMods(modIds)).map((m) => [String(m.id), m]));
		const rows = [...planned].map(([id, { file, dependencyOf }]) =>
			cfRowFor(packId, file, projects.get(id), dependencyOf)
		);
		db.transaction((tx) => {
			for (const row of rows) tx.insert(localPackFiles).values(row).run();
		});
		bump(packId);
		return {
			added: rows.map((r) => ({ title: r.title, version: r.versionNumber ?? '' })),
			skipped: skipped.map((id) => projects.get(id)?.name ?? id)
		};
	}

	const chosen = versionId
		? await resolveVersion(modTarget(pack), projectId, versionId)
		: undefined;
	const { planned, skipped } = await plan(pack, projectId, chosen);
	const projects = new Map(
		(await modrinth.getProjects([...planned.keys(), ...skipped])).map((p) => [p.id, p])
	);
	const rows = [...planned].map(([id, { version, dependencyOf }]) =>
		rowFor(packId, version, projects.get(id), dependencyOf)
	);
	db.transaction((tx) => {
		for (const row of rows) tx.insert(localPackFiles).values(row).run();
	});
	bump(packId);
	return {
		added: rows.map((r) => ({ title: r.title, version: r.versionNumber ?? '' })),
		skipped: skipped.map((id) => projects.get(id)?.title ?? id)
	};
}

export function removeFile(packId: number, fileId: number) {
	requirePack(packId);
	const row = db
		.select()
		.from(localPackFiles)
		.where(and(eq(localPackFiles.id, fileId), eq(localPackFiles.packId, packId)))
		.get();
	if (!row) throw new Error('File not found');
	db.delete(localPackFiles).where(eq(localPackFiles.id, fileId)).run();
	bump(packId);
}

/** Searches Modrinth or CurseForge for resource packs for this pack's Minecraft version. */
export async function searchResourcePacks(
	packId: number,
	query: string,
	limit: number,
	source: ModSource = 'modrinth'
) {
	const target = resourcePackTarget(requirePack(packId));
	return source === 'curseforge'
		? searchCurseForge(target, query, limit)
		: searchTarget(target, query, limit);
}

/** Adds a client resource pack to the pack's resourcepacks/, pinned to a version. */
export async function addResourcePack(
	packId: number,
	projectId: string,
	versionId?: string,
	source: ModSource = 'modrinth'
) {
	const pack = requirePack(packId);
	if (listFiles(packId).some((f) => f.source === source && f.projectId === projectId))
		throw new Error('Already in the pack');
	if (source === 'curseforge') {
		const file = await resolveCurseForgeFile(resourcePackTarget(pack), projectId, versionId);
		const project = await curseforge.getMod(parseCurseForgeId(projectId));
		const row = cfRowFor(packId, file, project, null, RESOURCE_PACKS);
		db.insert(localPackFiles).values(row).run();
		bump(packId);
		return { title: row.title, version: row.versionNumber ?? '' };
	}
	const version = await resolveVersion(resourcePackTarget(pack), projectId, versionId);
	const [project] = await modrinth.getProjects([projectId]);
	const row = rowFor(packId, version, project, null, RESOURCE_PACKS);
	db.insert(localPackFiles).values(row).run();
	bump(packId);
	return { title: row.title, version: row.versionNumber ?? '' };
}

/** A resource pack's versions that fit this pack, newest first; for the versions sheet. */
export async function listResourcePackVersions(
	packId: number,
	projectId: string,
	source: ModSource = 'modrinth'
) {
	const target = resourcePackTarget(requirePack(packId));
	return source === 'curseforge'
		? (await compatibleCurseForgeFiles(target, projectId)).map(curseforgeVersionChoice)
		: (await compatibleVersions(target, projectId)).map(versionChoice);
}

/** Sets the server resource pack that servers made from this pack start with. */
export async function setServerPack(
	packId: number,
	projectId: string,
	versionId?: string,
	source: ModSource = 'modrinth'
) {
	const pack = requirePack(packId);
	if (source === 'curseforge') {
		const file = await resolveCurseForgeFile(resourcePackTarget(pack), projectId, versionId);
		const url = file.downloadUrl ?? (await curseforge.getFileDownloadUrl(file.modId, file.id));
		if (!url || !url.startsWith('https://')) {
			throw new Error(
				'This CurseForge resource pack has third-party downloads disabled, so Minecraft clients cannot download it directly.'
			);
		}
		const project = await curseforge.getMod(parseCurseForgeId(projectId));
		const versionNumber = file.displayName || file.fileName;
		db.update(localPacks)
			.set({
				serverPackSource: 'curseforge',
				serverPackProjectId: projectId,
				serverPackVersionId: String(file.id),
				serverPackVersionNumber: versionNumber,
				serverPackTitle: project.name || projectId,
				serverPackIconUrl: project.logo?.thumbnailUrl ?? project.logo?.url ?? null
			})
			.where(eq(localPacks.id, packId))
			.run();
		bump(packId);
		return { title: project.name || projectId, version: versionNumber };
	}
	const version = await resolveVersion(resourcePackTarget(pack), projectId, versionId);
	const [project] = await modrinth.getProjects([projectId]);
	db.update(localPacks)
		.set({
			serverPackSource: 'modrinth',
			serverPackProjectId: projectId,
			serverPackVersionId: version.id,
			serverPackVersionNumber: version.version_number,
			serverPackTitle: project?.title ?? projectId,
			serverPackIconUrl: project?.icon_url ?? null
		})
		.where(eq(localPacks.id, packId))
		.run();
	bump(packId);
	return { title: project?.title ?? projectId, version: version.version_number };
}

const NO_SERVER_PACK = {
	serverPackSource: null,
	serverPackProjectId: null,
	serverPackVersionId: null,
	serverPackVersionNumber: null,
	serverPackTitle: null,
	serverPackIconUrl: null
};

export function clearServerPack(packId: number) {
	requirePack(packId);
	db.update(localPacks).set(NO_SERVER_PACK).where(eq(localPacks.id, packId)).run();
	bump(packId);
}

/** Every version of a project that runs in this pack, newest first. */
export async function listModVersions(
	packId: number,
	projectId: string,
	source: ModSource = 'modrinth'
) {
	const target = modTarget(requirePack(packId));
	return source === 'curseforge'
		? (await compatibleCurseForgeFiles(target, projectId)).map(curseforgeVersionChoice)
		: (await compatibleVersions(target, projectId)).map(versionChoice);
}

/** Pins a mod already in the pack to another version. */
export async function setModVersion(packId: number, fileId: number, versionId: string) {
	const pack = requirePack(packId);
	const row = listFiles(packId).find((f) => f.id === fileId);
	if (!row?.projectId)
		throw new Error('That file is not from Modrinth or CurseForge, so it has no other versions');
	if (row.source === 'curseforge') {
		const file = await resolveCurseForgeFile(targetFor(pack, row), row.projectId, versionId);
		const project = await curseforge.getMod(parseCurseForgeId(row.projectId));
		const { packId: _p, ...next } = cfRowFor(
			packId,
			file,
			project,
			row.dependencyOf,
			isResourcePack(row) ? RESOURCE_PACKS : 'mods'
		);
		db.update(localPackFiles).set(next).where(eq(localPackFiles.id, fileId)).run();
		bump(packId);
		return;
	}
	const version = await resolveVersion(targetFor(pack, row), row.projectId, versionId);
	const project = (await modrinth.getProjects([row.projectId]))[0];
	const { packId: _p, ...next } = rowFor(
		packId,
		version,
		project,
		row.dependencyOf,
		isResourcePack(row) ? RESOURCE_PACKS : 'mods'
	);
	db.update(localPackFiles).set(next).where(eq(localPackFiles.id, fileId)).run();
	bump(packId);
}

type VersionChange = {
	mcVersion: string;
	/** mods with a version for the new Minecraft version */
	compatible: { id: number; title: string; from: string; to: string }[];
	/** mods with none */
	incompatible: { id: number; title: string }[];
	/** files that are not from Modrinth, which cannot be checked */
	unchecked: number;
	/** the pack's chosen server pack, if any */
	serverPack:
		| { status: 'compatible'; title: string; from: string; to: string }
		| { status: 'incompatible'; title: string }
		| null;
};

/**
 * Looks up, once per mod (and for the server pack, if set), the version each would move to.
 * `chosen` holds those versions by file id so applying the change does not ask Modrinth again.
 */
async function planVersionChange(pack: LocalPack, mcVersion: string) {
	if (!(await isKnownVersion(pack.loader, mcVersion)))
		throw new Error(`${pack.loader} has no Minecraft ${mcVersion}`);
	const preview: VersionChange = {
		mcVersion,
		compatible: [],
		incompatible: [],
		unchecked: 0,
		serverPack: null
	};
	const files = listFiles(pack.id);
	const chosenMr = new Map<number, modrinth.ModrinthVersion>();
	const chosenCf = new Map<number, CurseForgeFile>();
	const cfReady = curseforge.curseForgeKeyStatus().configured;

	for (const file of files) {
		if (!file.projectId) {
			preview.unchecked++;
			continue;
		}
		const nextTarget = isResourcePack(file)
			? resourcePackTarget({ mcVersion })
			: modTarget({ loader: pack.loader, mcVersion });
		if (file.source === 'curseforge') {
			if (!cfReady) {
				preview.unchecked++;
				continue;
			}
			const candidates = await compatibleCurseForgeFiles(nextTarget, file.projectId);
			const found = candidates.find((f) => f.releaseType === CF_RELEASE.release) ?? candidates[0];
			if (found) {
				chosenCf.set(file.id, found);
				preview.compatible.push({
					id: file.id,
					title: file.title,
					from: file.versionNumber ?? '',
					to: found.displayName || found.fileName
				});
			} else preview.incompatible.push({ id: file.id, title: file.title });
			continue;
		}
		const found = pickVersion(await compatibleVersions(nextTarget, file.projectId));
		if (found) {
			chosenMr.set(file.id, found);
			preview.compatible.push({
				id: file.id,
				title: file.title,
				from: file.versionNumber ?? '',
				to: found.version_number
			});
		} else preview.incompatible.push({ id: file.id, title: file.title });
	}
	let serverPackVersion: { id: string; versionNumber: string } | undefined;
	if (pack.serverPackProjectId) {
		const title = pack.serverPackTitle ?? pack.serverPackProjectId;
		if (pack.serverPackSource === 'curseforge') {
			if (cfReady) {
				const candidates = await compatibleCurseForgeFiles(
					resourcePackTarget({ mcVersion }),
					pack.serverPackProjectId
				);
				const found = candidates.find((f) => f.releaseType === CF_RELEASE.release) ?? candidates[0];
				if (found)
					serverPackVersion = {
						id: String(found.id),
						versionNumber: found.displayName || found.fileName
					};
			}
		} else {
			const found = pickVersion(
				await compatibleVersions(resourcePackTarget({ mcVersion }), pack.serverPackProjectId)
			);
			if (found) serverPackVersion = { id: found.id, versionNumber: found.version_number };
		}
		preview.serverPack = serverPackVersion
			? {
					status: 'compatible',
					title,
					from: pack.serverPackVersionNumber ?? '',
					to: serverPackVersion.versionNumber
				}
			: { status: 'incompatible', title };
	}
	return { preview, files, chosenMr, chosenCf, serverPackVersion };
}

/** What changing the Minecraft version would do to each mod and the server pack, without changing anything. */
export async function previewVersionChange(
	packId: number,
	mcVersion: string
): Promise<VersionChange> {
	return (await planVersionChange(requirePack(packId), mcVersion)).preview;
}

/**
 * Moves the pack to another Minecraft version, re-pinning every mod and the server pack. Mods or a
 * server pack with no version for it block the change unless `dropIncompatible` says to remove them.
 */
export async function applyVersionChange(
	packId: number,
	mcVersion: string,
	dropIncompatible = false
) {
	const pack = requirePack(packId);
	const { preview, files, chosenMr, chosenCf, serverPackVersion } = await planVersionChange(
		pack,
		mcVersion
	);
	const serverPackBlocked = preview.serverPack?.status === 'incompatible';
	if ((preview.incompatible.length || serverPackBlocked) && !dropIncompatible) {
		if (preview.incompatible.length)
			throw new Error(
				`${preview.incompatible.length} mods have no version for Minecraft ${mcVersion}; remove them first`
			);
		throw new Error(
			`The server pack ${preview.serverPack!.title} has no version for Minecraft ${mcVersion}; remove it first`
		);
	}
	const loaderVersion = (await latestBuild(pack.loader, mcVersion)) ?? null;
	const serverPack = !pack.serverPackProjectId
		? {}
		: serverPackVersion
			? {
					serverPackVersionId: serverPackVersion.id,
					serverPackVersionNumber: serverPackVersion.versionNumber
				}
			: NO_SERVER_PACK;
	const mrIds = files.flatMap((f) => (f.source === 'modrinth' && f.projectId ? [f.projectId] : []));
	const cfIds = files.flatMap((f) =>
		f.source === 'curseforge' && f.projectId ? [parseCurseForgeId(f.projectId)] : []
	);
	const [mrProjects, cfProjects] = await Promise.all([
		mrIds.length
			? modrinth.getProjects(mrIds).then((list) => new Map(list.map((p) => [p.id, p])))
			: Promise.resolve(new Map<string, modrinth.ModrinthProject>()),
		cfIds.length && curseforge.curseForgeKeyStatus().configured
			? curseforge.getMods(cfIds).then((list) => new Map(list.map((m) => [String(m.id), m])))
			: Promise.resolve(new Map<string, CurseForgeMod>())
	]);
	const byId = new Map(files.map((f) => [f.id, f]));
	const rows = new Map<number, ReturnType<typeof rowFor>>();
	for (const item of preview.compatible) {
		const file = byId.get(item.id)!;
		const folder = isResourcePack(file) ? RESOURCE_PACKS : 'mods';
		rows.set(
			item.id,
			file.source === 'curseforge'
				? cfRowFor(
						packId,
						chosenCf.get(item.id)!,
						cfProjects.get(file.projectId!),
						file.dependencyOf,
						folder
					)
				: rowFor(
						packId,
						chosenMr.get(item.id)!,
						mrProjects.get(file.projectId!),
						file.dependencyOf,
						folder
					)
		);
	}
	db.transaction((tx) => {
		for (const [id, row] of rows) {
			const { packId: _p, ...next } = row;
			tx.update(localPackFiles).set(next).where(eq(localPackFiles.id, id)).run();
		}
		for (const item of preview.incompatible)
			tx.delete(localPackFiles).where(eq(localPackFiles.id, item.id)).run();
		tx.update(localPacks)
			.set({ mcVersion, loaderVersion, ...serverPack })
			.where(eq(localPacks.id, packId))
			.run();
	});
	bump(packId);
	return { updated: rows.size, removed: preview.incompatible.length };
}

/** The loader builds a pack may use on its Minecraft version, newest first. */
export async function packLoaderBuilds(packId: number) {
	const pack = requirePack(packId);
	return loaderBuilds(pack.loader, pack.mcVersion);
}

/** Pins the pack to one loader build; a change of Minecraft version moves it to that version's newest. */
export async function setLoaderVersion(packId: number, loaderVersion: string) {
	const pack = requirePack(packId);
	if (!(await loaderBuilds(pack.loader, pack.mcVersion)).includes(loaderVersion))
		throw new Error(`${pack.loader} has no build ${loaderVersion} for Minecraft ${pack.mcVersion}`);
	if (loaderVersion === pack.loaderVersion) return;
	db.update(localPacks).set({ loaderVersion }).where(eq(localPacks.id, packId)).run();
	bump(packId);
}
