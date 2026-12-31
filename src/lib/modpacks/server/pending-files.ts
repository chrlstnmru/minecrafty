/**
 * Tracks manually downloaded CurseForge files still needed to finish a modpack install or update.
 * Stored at `data/instances/<id>/pending-files.json` while the instance is in `needs_files`.
 */
import { eq } from 'drizzle-orm';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

import type { BlockedCurseForgeFile } from '#lib/mods/curseforge-blocked.js';
import type { SuppliedUpload } from '#lib/mods/server/curseforge-mods.js';

import { sha1 } from '#lib/files/server/change-set.js';
import { addNewMods, disabledPath, modRow } from '#lib/mods/server/installed-mods.js';
import { instanceDir, serverDir } from '#lib/server/config.js';
import { db } from '#lib/server/db/index.js';
import { instances } from '#lib/server/db/schema.js';
import * as jobs from '#lib/server/instance-jobs.js';
import { curseforgeFingerprint } from '#lib/server/murmur2.js';

import { readManifest, writeManifest } from './modpack-manifest';
import { safeJoin } from './mrpack';

export type PendingFile = BlockedCurseForgeFile & {
	/** relative target path inside the server folder, e.g. mods/foo.jar */
	path: string;
	/** true when replacing a disabled mod that should stay disabled */
	disabled?: boolean;
	projectUrl: string | null;
	iconUrl: string | null;
	versionNumber: string;
};

export type PendingFilesManifest = {
	kind: 'install' | 'update';
	files: PendingFile[];
};

const manifestPath = (instanceId: number) => join(instanceDir(instanceId), 'pending-files.json');

export function readPendingFiles(instanceId: number): PendingFilesManifest | null {
	const path = manifestPath(instanceId);
	if (!existsSync(path)) return null;
	try {
		return JSON.parse(readFileSync(path, 'utf8')) as PendingFilesManifest;
	} catch {
		return null;
	}
}

export function writePendingFiles(instanceId: number, manifest: PendingFilesManifest) {
	if (!manifest.files.length) {
		clearPendingFiles(instanceId);
		return;
	}
	writeFileSync(manifestPath(instanceId), JSON.stringify(manifest, null, 2));
}

function clearPendingFiles(instanceId: number) {
	rmSync(manifestPath(instanceId), { force: true });
}

/**
 * Matches uploaded jars against an instance's pending CurseForge files (incremental uploads are
 * allowed). Writes verified jars to disk, tracks them in installed_mods + modpack.json, and flips
 * the instance to `ready` once all pending files have been supplied.
 */
export async function supplyPendingFiles(instanceId: number, uploads: SuppliedUpload[]) {
	return jobs.run(instanceId, 'write', async (inst, { progress }) => {
		if (inst.installState !== 'needs_files')
			throw new Error('This server is not waiting on manual files');
		const pending = readPendingFiles(instanceId);
		if (!pending?.files.length) {
			db.update(instances)
				.set({ installState: 'ready', installMessage: null })
				.where(eq(instances.id, instanceId))
				.run();
			return { supplied: [] as string[], remaining: 0, ready: true };
		}

		const remaining = new Map(pending.files.map((f) => [f.fileId, f]));
		const matched: { item: PendingFile; bytes: Uint8Array; sha1Hex: string }[] = [];

		for (const upload of uploads) {
			const sha1Hex = sha1(upload.bytes);
			const fp = curseforgeFingerprint(upload.bytes);
			const found = [...remaining.values()].find(
				(item) => (item.sha1 && item.sha1.toLowerCase() === sha1Hex) || item.fingerprint === fp
			);
			if (!found) {
				throw new Error(
					`${upload.name} does not match any of the pending CurseForge files. Make sure you downloaded the exact version linked.`
				);
			}
			matched.push({ item: found, bytes: upload.bytes, sha1Hex });
			remaining.delete(found.fileId);
		}

		const server = serverDir(instanceId);
		const modRows: ReturnType<typeof modRow>[] = [];
		const packManifest = readManifest(instanceId);

		for (const { item, bytes, sha1Hex } of matched) {
			progress(`Saving ${item.title}`);
			const rel = item.disabled ? disabledPath(item.path) : item.path;
			const dest = safeJoin(server, rel);
			mkdirSync(dirname(dest), { recursive: true });
			await Bun.write(dest, bytes);

			if (/^(mods|plugins)\//.test(item.path) && item.path.endsWith('.jar')) {
				modRows.push(
					modRow({
						instanceId,
						source: 'curseforge',
						projectId: item.projectId,
						version: { id: item.fileId, version_number: item.versionNumber },
						project: { title: item.title, icon_url: item.iconUrl },
						file: rel,
						url: item.projectUrl,
						hash: String(item.fingerprint)
					})
				);
			}
			if (packManifest) packManifest.files[item.path] = sha1Hex;
		}

		addNewMods(modRows);
		if (packManifest) writeManifest(instanceId, packManifest);

		const left = [...remaining.values()];
		if (left.length) {
			writePendingFiles(instanceId, { ...pending, files: left });
		} else {
			clearPendingFiles(instanceId);
			db.update(instances)
				.set({ installState: 'ready', installMessage: null })
				.where(eq(instances.id, instanceId))
				.run();
		}

		return {
			supplied: matched.map((m) => m.item.title),
			remaining: left.length,
			ready: left.length === 0
		};
	});
}

/** Clears remaining pending files and marks the instance ready so it can start without them. */
export function skipPendingFiles(instanceId: number) {
	jobs.assertWritable(instanceId);
	clearPendingFiles(instanceId);
	db.update(instances)
		.set({ installState: 'ready', installMessage: null })
		.where(eq(instances.id, instanceId))
		.run();
}
