import { createReadStream, existsSync, mkdirSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';

import { sha1 } from '#lib/files/server/change-set.js';
import {
	disabledPath,
	forgetFiles,
	isDisabled,
	setFileEnabled
} from '#lib/mods/server/installed-mods.js';
import { writeBackup } from '#lib/server/backups.js';
import * as jobs from '#lib/server/instance-jobs.js';
import { getInstance, serverDir } from '#lib/server/instances.js';
import { javaChoiceAfter, requiredJavaMajor } from '#lib/server/java.js';
import { installServer, type Loader } from '#lib/server/loaders.js';
import { mergeStaged } from '#lib/server/staged-install.js';

import { readManifest, writeManifest, type PackManifest } from './modpack-manifest';
import {
	downloadFiles,
	packFileHashes,
	trackCurseForgeMods,
	trackMods,
	type LoadedPack
} from './modpacks';
import { safeJoin, type IndexFile } from './mrpack';
import { packSourceOf, type ModpackInfo } from './pack-source';
import { writePendingFiles, type PendingFile } from './pending-files';

type Decision = 'nothing' | 'add' | 'update' | 'remove' | 'kept' | 'conflict';

/**
 * What an update does to one file, from three hashes: `installed` is what the old pack version
 * put there (undefined when it did not list the file), `wanted` is what the new version has
 * (undefined when it drops the file), and `current` is what is on disk now (null when missing).
 *
 * A file the player changed is never overwritten or removed: `kept` when the pack did not touch
 * it before, `conflict` when both the pack and the player changed it. A file the player deleted
 * stays deleted, and one that already matches the new version needs nothing.
 */
function decide(
	installed: string | undefined,
	wanted: string | undefined,
	current: string | null
): Decision {
	if (wanted === undefined) {
		if (installed === undefined || current === null) return 'nothing';
		return current === installed ? 'remove' : 'kept';
	}
	if (installed === wanted) return 'nothing';
	if (installed === undefined) {
		if (current === null) return 'add';
		return current === wanted ? 'nothing' : 'kept';
	}
	if (current === null || current === wanted) return 'nothing';
	return current === installed ? 'update' : 'conflict';
}

async function hashFile(path: string) {
	const hash = new Bun.CryptoHasher('sha1');
	for await (const chunk of createReadStream(path)) hash.update(chunk as Buffer);
	return hash.digest('hex');
}

/** What a pack version would do to this instance. Nothing is changed by computing it. */
export type PackPlan = {
	versionId: string;
	versionNumber: string;
	name: string;
	mcVersion: string;
	loader: Loader;
	loaderVersion: string | null;
	/** the new version needs a different Minecraft version or loader build than the instance has */
	loaderChange: boolean;
	/** pack files to download: new ones and ones the pack changed, with whether the old copy was disabled */
	download: { file: IndexFile; disabled: boolean }[];
	/** files (as they are on disk) to delete because the pack dropped them */
	remove: string[];
	/** config files to write from the pack, and to delete */
	writeConfigs: string[];
	removeConfigs: string[];
	/** files the user changed that the pack also touches; they are left as they are */
	kept: string[];
	/** the subset of `kept` that are configs the pack changed (replaced only when asked) */
	conflicts: string[];
	downloadBytes: number;
};

/** The current copy of a pack file: where it is on disk (it may have been disabled), or null. */
function onDisk(server: string, rel: string) {
	if (existsSync(join(server, rel))) return rel;
	if (existsSync(join(server, disabledPath(rel)))) return disabledPath(rel);
	return null;
}

async function planModpackUpdate(
	instanceId: number,
	pack: LoadedPack,
	options: { replaceConfigs: boolean }
): Promise<PackPlan> {
	const inst = getInstance(instanceId);
	const source = inst && packSourceOf(inst);
	if (!inst || !source) throw new Error('This instance was not created from a modpack');
	const manifest = readManifest(instanceId);
	if (!manifest) throw new Error('There is no record of what the modpack installed here');
	const { summary } = pack;
	if (summary.projectId !== source.id) throw new Error('That is a different modpack');
	if (summary.loader !== inst.loader)
		throw new Error(
			`This version uses ${summary.loader} and the instance runs ${inst.loader}; create a new instance for it`
		);

	const server = serverDir(instanceId);
	const plan: PackPlan = {
		versionId: summary.versionId,
		versionNumber: summary.versionNumber,
		name: summary.name,
		mcVersion: summary.mcVersion,
		loader: summary.loader,
		loaderVersion: summary.loaderVersion,
		loaderChange:
			summary.mcVersion !== inst.mcVersion ||
			(summary.loaderVersion ?? null) !== (inst.loaderVersion ?? null),
		download: [],
		remove: [],
		writeConfigs: [],
		removeConfigs: [],
		kept: [],
		conflicts: [],
		downloadBytes: 0
	};

	const hashOf = async (rel: string | null) => (rel === null ? null : hashFile(join(server, rel)));

	const newFiles = new Map(pack.mrpack.files.map((f) => [f.path, f]));
	for (const [path, file] of newFiles) {
		safeJoin(server, path);
		const wanted = file.hashes.sha1;
		if (!wanted) throw new Error(`${path} has no SHA-1 in the modpack`);
		const installed = manifest.files[path];
		if (installed === wanted) continue;
		const current = onDisk(server, path);
		const decision = decide(installed, wanted, await hashOf(current));
		if (decision === 'add') plan.download.push({ file, disabled: false });
		else if (decision === 'update') plan.download.push({ file, disabled: isDisabled(current!) });
		else if (decision === 'kept' || decision === 'conflict') plan.kept.push(path);
	}
	for (const [path, installed] of Object.entries(manifest.files)) {
		if (newFiles.has(path)) continue;
		const current = onDisk(server, path);
		const decision = decide(installed, undefined, await hashOf(current));
		if (decision === 'remove') plan.remove.push(current!);
		else if (decision === 'kept') plan.kept.push(path);
	}

	const newConfigs = new Map<string, string>();
	for (const [path, entry] of pack.mrpack.overrides)
		newConfigs.set(path, sha1(pack.mrpack.read(entry)));
	const configOnDisk = (path: string) => (existsSync(join(server, path)) ? path : null);
	for (const [path, wanted] of newConfigs) {
		const installed = manifest.overrides[path];
		if (installed === wanted) continue;
		const decision = decide(installed, wanted, await hashOf(configOnDisk(path)));
		if (decision === 'add' || decision === 'update') plan.writeConfigs.push(path);
		else if (decision === 'kept') plan.kept.push(path);
		else if (decision === 'conflict') {
			plan.conflicts.push(path);
			if (options.replaceConfigs) plan.writeConfigs.push(path);
			else plan.kept.push(path);
		}
	}
	for (const [path, installed] of Object.entries(manifest.overrides)) {
		if (newConfigs.has(path)) continue;
		const decision = decide(installed, undefined, await hashOf(configOnDisk(path)));
		if (decision === 'remove') plan.removeConfigs.push(path);
		else if (decision === 'kept') plan.kept.push(path);
	}

	plan.downloadBytes = plan.download.reduce((sum, d) => sum + (d.file.fileSize ?? 0), 0);
	return plan;
}

/** The pack an instance came from and every version of it, newest first. */
export async function modpackInfo(instanceId: number): Promise<ModpackInfo> {
	const inst = getInstance(instanceId);
	if (!inst) throw new Error('Instance not found');
	const source = packSourceOf(inst);
	if (!source?.installedVersionId || !readManifest(instanceId))
		return { pack: null, source: 'modrinth', versions: [], error: null };
	return source.describe();
}

/** What updating to `versionId` would change, with nothing touched. */
export async function previewModpackUpdate(
	instanceId: number,
	versionId: string,
	options: { replaceConfigs: boolean }
) {
	const inst = getInstance(instanceId);
	if (!inst) throw new Error('Instance not found');
	const source = packSourceOf(inst);
	if (!source) throw new Error('This instance was not created from a modpack');
	const plan = await planModpackUpdate(instanceId, await source.load(versionId), options);
	const { download, ...rest } = plan;
	const old = readManifest(instanceId)?.files ?? {};
	return {
		...rest,
		added: download.filter((d) => old[d.file.path] === undefined).map((d) => d.file.path),
		updated: download.filter((d) => old[d.file.path] !== undefined).map((d) => d.file.path)
	};
}

/**
 * Starts moving an instance to another version of its modpack. The checks run now and throw;
 * the rest runs in the background while the instance shows as installing, and `finished`
 * settles when it is over. Files the user changed are never overwritten (a changed config is
 * replaced only when `replaceConfigs` says so). Everything is downloaded and prepared beside
 * the server first, so a failed download leaves the server exactly as it was.
 */
export async function startModpackUpdate(
	instanceId: number,
	opts: { versionId: string; backup: boolean; replaceConfigs: boolean }
) {
	const found = getInstance(instanceId);
	if (!found || !packSourceOf(found))
		throw new Error('This instance was not created from a modpack');
	const inst = await jobs.check(instanceId, 'update');
	const source = packSourceOf(inst)!;
	if (opts.versionId === source.installedVersionId) throw new Error('Already on that version');

	const pack = await source.load(opts.versionId);
	const plan = await planModpackUpdate(instanceId, pack, opts);
	const server = serverDir(instanceId);
	const from = source.installedLabel;

	const { finished } = await jobs.start(
		instanceId,
		'update',
		async ({ staging: makeStaging, progress, commit }) => {
			if (opts.backup) {
				progress('Backing up the server');
				await writeBackup(
					instanceId,
					'before-update',
					`Before updating to ${plan.name} ${plan.versionNumber}`
				);
			}
			const staging = makeStaging();
			if (plan.loaderChange) {
				progress('Installing the new server');
				await installServer({
					serverDir: staging,
					loader: plan.loader,
					mc: plan.mcVersion,
					build: plan.loaderVersion ?? undefined
				});
			}
			await downloadFiles(
				staging,
				plan.download.map((d) => d.file),
				progress
			);
			const configs = pack.mrpack.overrides;
			for (const path of plan.writeConfigs) {
				const dest = safeJoin(staging, path);
				mkdirSync(dirname(dest), { recursive: true });
				await Bun.write(dest, pack.mrpack.read(configs.get(path)!));
			}

			progress('Replacing the old files');
			commit();
			// a disabled mod that gets a new version keeps its place at the old path until it is re-disabled
			const replaced = plan.download
				.filter((d) => d.disabled)
				.map((d) => disabledPath(d.file.path));
			for (const path of [...plan.remove, ...plan.removeConfigs, ...replaced])
				rmSync(join(server, path), { force: true });
			mergeStaged(server, staging, plan.loaderChange ? { freshInstall: plan.loader } : {});

			// the Mods tab follows the files: drop what changed or went, record what is new
			forgetFiles(instanceId, [...plan.remove, ...plan.download.map((d) => d.file.path)]);
			if (pack.curseforgeTracked) {
				trackCurseForgeMods(
					instanceId,
					plan.download.map((d) => d.file),
					pack.curseforgeTracked
				);
			} else {
				await trackMods(
					instanceId,
					plan.download.map((d) => d.file)
				);
			}
			for (const { file } of plan.download.filter((d) => d.disabled))
				setFileEnabled(instanceId, file.path, false);

			const manifest: PackManifest = {
				files: await packFileHashes(server, pack.mrpack.files),
				overrides: Object.fromEntries(
					[...configs].map(([path, entry]) => [path, sha1(pack.mrpack.read(entry))])
				)
			};
			writeManifest(instanceId, manifest);

			const pendingBlocked: PendingFile[] = [];
			for (const item of pack.blocked ?? []) {
				const cur = onDisk(server, item.path);
				const curHash = cur ? await hashFile(join(server, cur)) : null;
				if (item.sha1 && curHash === item.sha1.toLowerCase()) continue;
				pendingBlocked.push({ ...item, disabled: cur ? isDisabled(cur) : false });
			}
			if (pendingBlocked.length) {
				writePendingFiles(instanceId, { kind: 'update', files: pendingBlocked });
			}

			const java = plan.loaderChange
				? javaChoiceAfter(inst.javaMajor, await requiredJavaMajor(plan.mcVersion))
				: { javaMajor: inst.javaMajor, note: '' };

			const parts = [
				plan.download.length ? `${plan.download.length} files downloaded` : null,
				plan.remove.length ? `${plan.remove.length} removed` : null,
				plan.writeConfigs.length ? `${plan.writeConfigs.length} configs updated` : null,
				pendingBlocked.length ? `${pendingBlocked.length} need manual upload` : null
			].filter(Boolean);
			return {
				set: {
					mcVersion: plan.mcVersion,
					loaderVersion: plan.loaderVersion,
					javaMajor: java.javaMajor,
					...source.recordVersion(plan),
					packName: plan.name,
					packIconUrl: pack.summary.iconUrl
				},
				finalState: pendingBlocked.length ? 'needs_files' : 'ready',
				message:
					`Updated ${plan.name} from ${from} to ${plan.versionNumber}` +
					(parts.length ? `: ${parts.join(', ')}.` : '.') +
					java.note,
				details: plan.kept.length
					? [`Left as they were, because you changed them (${plan.kept.length}):`, ...plan.kept]
					: undefined
			};
		},
		{ audit: 'modpack' }
	);

	return { plan, finished };
}
