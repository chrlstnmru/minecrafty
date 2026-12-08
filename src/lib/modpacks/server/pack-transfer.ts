import { mkdirSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';

import type { PackLoader } from '#lib/pack-loaders.js';

import { CONFIG_SIDES } from '#lib/config-sides.js';
import { isHostCode } from '#lib/files/server/file-policy.js';
import { useAsServerPack } from '#lib/mods/server/packs.js';
import { db } from '#lib/server/db/index.js';
import { localPackFiles, localPacks } from '#lib/server/db/schema.js';
import * as modrinth from '#lib/server/modrinth.js';
import { zipChunks, type ZipEntry } from '#lib/server/zip-writer.js';

import {
	cleanName,
	deletePack,
	iconUrlOf,
	listFiles,
	MAX_NAME,
	packDir,
	requirePack,
	sideOf
} from './local-packs';
import { startImportLoaded, summarize, type LoadedPack } from './modpacks';
import { readMrpack, writeIndex, type IndexFile } from './mrpack';
import { configPath, listOverrides } from './pack-configs';

// .mrpack import/export and installing a builder pack into a new instance.

const MAX_ENV = { required: 'required', optional: 'optional', unsupported: 'unsupported' } as const;

/** The pack as a Modrinth modpack index. */
export function buildIndex(packId: number) {
	const pack = requirePack(packId);
	const files = listFiles(packId).map((f): IndexFile => ({
		path: f.path,
		hashes: { ...(f.sha1 ? { sha1: f.sha1 } : {}), ...(f.sha512 ? { sha512: f.sha512 } : {}) },
		env: {
			...(f.clientSide ? { client: MAX_ENV[f.clientSide as keyof typeof MAX_ENV] } : {}),
			...(f.serverSide ? { server: MAX_ENV[f.serverSide as keyof typeof MAX_ENV] } : {})
		},
		downloads: JSON.parse(f.downloads) as string[],
		...(f.size ? { fileSize: f.size } : {})
	}));
	return writeIndex(
		{
			name: pack.name,
			summary: pack.description,
			versionNumber: String(pack.revision),
			mcVersion: pack.mcVersion,
			loader: pack.loader,
			loaderVersion: pack.loaderVersion
		},
		files
	);
}

/** The entries of the pack's .mrpack: the index, then every config file in its folder. */
export async function exportEntries(
	packId: number
): Promise<{ filename: string; entries: ZipEntry[] }> {
	const pack = requirePack(packId);
	mkdirSync(packDir(packId), { recursive: true });
	const indexPath = join(packDir(packId), 'modrinth.index.json');
	await Bun.write(indexPath, JSON.stringify(buildIndex(packId), null, '\t'));
	const modified = new Date();
	const entries: ZipEntry[] = [
		{ kind: 'file', name: 'modrinth.index.json', path: indexPath, modified }
	];
	for (const file of listOverrides(packId))
		entries.push({
			kind: 'file',
			name: file.path,
			path: join(packDir(packId), file.path),
			modified
		});
	const safe = pack.name.replace(/[^\w.-]+/g, '-').replace(/^-+|-+$/g, '') || 'modpack';
	return { filename: `${safe}-${pack.revision}.mrpack`, entries };
}

/** The whole .mrpack in memory, for installing it on a server. */
export async function exportBytes(packId: number) {
	const { entries, filename } = await exportEntries(packId);
	const parts: Uint8Array[] = [];
	for await (const chunk of zipChunks(entries)) parts.push(chunk);
	return { filename, bytes: Buffer.concat(parts) };
}

/**
 * Makes a pack from a Modrinth .mrpack. Files Modrinth knows by hash get their project and
 * version back (so they can be re-pinned); any other file is kept as it is. Config files are kept
 * in the folder they came in: overrides/, server-overrides/ or client-overrides/. With `vettedOnly` (an
 * import by anyone but the owner), a pack with a file Modrinth does not know, or with code in its
 * config files, is refused: either could run anything on the host once installed.
 */
export async function importMrpack(
	bytes: Uint8Array,
	nameOverride?: string,
	{ vettedOnly = false } = {}
) {
	const mrpack = readMrpack(bytes);
	if (mrpack.loader === 'vanilla')
		throw new Error(
			'This pack has no mod loader; the builder makes fabric, quilt, forge or neoforge packs'
		);
	const loader = mrpack.loader as PackLoader;
	const configs = mrpack.configs(CONFIG_SIDES);

	const sha512s = mrpack.files.flatMap((f) => (f.hashes.sha512 ? [f.hashes.sha512] : []));
	const known = await modrinth.versionsByHashes(sha512s);
	if (vettedOnly) {
		const unknown = mrpack.files.find((f) => !f.hashes.sha512 || !known[f.hashes.sha512]);
		if (unknown)
			throw new Error(
				`Only the owner may import a pack with files Modrinth does not know, such as ${unknown.path}`
			);
		const code = [...configs.keys()].find(isHostCode);
		if (code)
			throw new Error(
				`Only the owner may import a pack with code in its config files, such as ${code}`
			);
	}
	const projects = new Map(
		(await modrinth.getProjects(Object.values(known).map((v) => v.project_id))).map((p) => [
			p.id,
			p
		])
	);

	const pack = db
		.insert(localPacks)
		.values({
			name: cleanName((nameOverride ?? mrpack.name).slice(0, MAX_NAME)),
			description: mrpack.summary.slice(0, 500),
			loader,
			loaderVersion: mrpack.loaderVersion,
			mcVersion: mrpack.mcVersion
		})
		.returning()
		.get();

	try {
		db.transaction((tx) => {
			const seen = new Set<string>();
			for (const f of mrpack.files) {
				if (seen.has(f.path)) continue;
				seen.add(f.path);
				const version = f.hashes.sha512 ? known[f.hashes.sha512] : undefined;
				const project = version ? projects.get(version.project_id) : undefined;
				tx.insert(localPackFiles)
					.values({
						packId: pack.id,
						projectId: version?.project_id ?? null,
						versionId: version?.id ?? null,
						versionNumber: version?.version_number ?? null,
						title: project?.title ?? basename(f.path),
						iconUrl: project?.icon_url ?? null,
						path: f.path,
						downloads: JSON.stringify(f.downloads),
						sha1: f.hashes.sha1 ?? null,
						sha512: f.hashes.sha512 ?? null,
						size: f.fileSize ?? null,
						clientSide: sideOf(f.env?.client) ?? sideOf(project?.client_side),
						serverSide: sideOf(f.env?.server) ?? sideOf(project?.server_side),
						dependencyOf: null
					})
					.run();
			}
		});
		for (const [rel, entry] of configs) {
			const data = mrpack.read(entry);
			const dest = configPath(pack.id, rel);
			mkdirSync(dirname(dest), { recursive: true });
			await Bun.write(dest, data);
		}
	} catch (e) {
		deletePack(pack.id);
		throw e;
	}
	return pack;
}

/** How a server made from a builder pack names its source and revision, in the modpack updater's terms. */
export const localPackSource = (packId: number) => `local:${packId}`;
export const localRevisionId = (revision: number) => `rev:${revision}`;

/** The pack at its current revision, read the way a downloaded .mrpack is. */
export async function loadLocalPack(packId: number): Promise<LoadedPack> {
	const pack = requirePack(packId);
	const mrpack = readMrpack((await exportBytes(packId)).bytes);
	return {
		mrpack,
		summary: summarize(mrpack, {
			projectId: localPackSource(pack.id),
			versionId: localRevisionId(pack.revision),
			versionNumber: `revision ${pack.revision}`,
			name: pack.name,
			iconUrl: iconUrlOf(pack.id)
		})
	};
}

/**
 * Creates an instance from the pack and installs it in the background, the way a Modrinth
 * modpack is: the loader's server, each file checksum-verified, then the config files. The
 * instance records which pack and revision it was made from.
 */
export async function startInstall(
	packId: number,
	opts: { name: string; port: number; ramMaxMb: number; eulaAccepted: boolean }
) {
	const pack = requirePack(packId);
	if (!listFiles(packId).length)
		throw new Error('Add at least one mod before making a server from this pack');
	const loaded = await loadLocalPack(packId);
	const serverPack = pack.serverPackProjectId
		? { projectId: pack.serverPackProjectId, versionId: pack.serverPackVersionId ?? undefined }
		: null;
	return startImportLoaded(
		loaded,
		opts,
		{
			packName: pack.name,
			packIconUrl: iconUrlOf(pack.id),
			fromPackId: pack.id,
			fromPackRevision: pack.revision
		},
		serverPack
			? async (instanceId, progress) => {
					progress('Setting the server resource pack');
					// the server works without it, so a pack Modrinth no longer serves does not fail the install
					await useAsServerPack(instanceId, serverPack.projectId, serverPack.versionId).catch(
						() => undefined
					);
				}
			: undefined
	);
}
