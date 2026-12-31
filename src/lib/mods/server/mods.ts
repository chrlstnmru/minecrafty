import { and, eq } from 'drizzle-orm';
import { existsSync, mkdirSync, readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';

import type { BlockedCurseForgeFile } from '#lib/mods/curseforge-blocked.js';
import type { ModSource } from '#lib/schemas/common.js';

import { modSupport } from '#lib/mods/mod-support.js';
import * as curseforge from '#lib/server/curseforge.js';
import { db } from '#lib/server/db/index.js';
import { installedMods } from '#lib/server/db/schema.js';
import { downloadFile } from '#lib/server/download.js';
import { assertWritable, run, type Report } from '#lib/server/instance-jobs.js';
import { getInstance, serverDir, type Instance } from '#lib/server/instances.js';
import * as modrinth from '#lib/server/modrinth.js';

import {
	checkCurseForgeUpdates,
	compatibleCurseForgeFiles,
	curseforgeSha1,
	curseforgeVersionChoice,
	matchSuppliedFiles,
	parseCurseForgeId,
	planCurseForgeMods,
	resolveCurseForgeFile,
	searchCurseForge,
	validateCurseForgeFileName,
	type SuppliedUpload
} from './curseforge-mods';
import {
	disabledPath,
	enabledPath,
	isDisabled,
	modRow,
	removeRow,
	saveMods,
	setFileEnabled,
	setSides,
	type InstalledMod
} from './installed-mods';
import {
	compatibleVersions,
	latestVersions,
	modTarget,
	pickFile,
	planMods,
	projectSides,
	resolveVersion,
	searchTarget,
	versionChoice
} from './mod-target';

export { modSupport };

function instanceRow(instanceId: number): Instance {
	const inst = getInstance(instanceId);
	if (!inst) throw new Error('Instance not found');
	if (!modSupport(inst.loader).supported)
		throw new Error(`${inst.loader} servers do not support mods or plugins`);
	return inst;
}

export function listInstalled(instanceId: number) {
	return db
		.select()
		.from(installedMods)
		.where(and(eq(installedMods.instanceId, instanceId), eq(installedMods.kind, 'mod')))
		.orderBy(installedMods.title)
		.all()
		.map((row) => ({ ...row, enabled: !isDisabled(row.file) }));
}

export async function search(
	instanceId: number,
	query: string,
	limit: number,
	source: ModSource = 'modrinth'
) {
	const inst = instanceRow(instanceId);
	const target = modTarget(inst);
	return source === 'curseforge'
		? searchCurseForge(target, query, limit)
		: searchTarget(target, query, limit);
}

/** Which versions to install: the requested project plus every required dependency not installed yet. */
function plan(inst: Instance, projectId: string, rootVersion?: modrinth.ModrinthVersion) {
	return planMods(
		modTarget(inst),
		new Set(
			listInstalled(inst.id)
				.filter((m) => m.source === 'modrinth')
				.map((m) => m.projectId)
		),
		projectId,
		{ root: rootVersion }
	);
}

/**
 * Downloads every planned file and records it. A failure removes whatever was already
 * written. `replacing` is the row an update supersedes: its file is swapped out only once
 * everything else succeeded.
 */
async function apply(
	inst: Instance,
	{ planned, skipped }: Awaited<ReturnType<typeof planMods>>,
	progress: Report,
	replacing?: InstalledMod
) {
	const projects = new Map(
		(await modrinth.getProjects([...planned.keys(), ...skipped])).map((p) => [p.id, p])
	);
	const folder = modSupport(inst.loader).folder;
	mkdirSync(join(serverDir(inst.id), folder), { recursive: true });

	const written: string[] = [];
	const rows: ReturnType<typeof modRow>[] = [];
	try {
		for (const [id, { version, dependencyOf }] of planned) {
			const file = pickFile(version);
			const rel = `${folder}/${file.filename}`;
			const dest = join(serverDir(inst.id), rel);
			if (
				rel !== replacing?.file &&
				((await Bun.file(dest).exists()) || (await Bun.file(disabledPath(dest)).exists()))
			)
				throw new Error(`${rel} already exists`);
			const label = `Downloading ${projects.get(id)?.title ?? file.filename}`;
			progress(label);
			await downloadFile(
				dest,
				{ url: file.url, hash: { algo: 'sha512', value: file.hashes.sha512 } },
				(done, total) => progress(label, { done, total, bytes: true })
			);
			written.push(dest);
			rows.push(
				modRow({
					instanceId: inst.id,
					projectId: id,
					version,
					project: projects.get(id),
					file: rel,
					hash: file.hashes.sha512,
					dependencyOf: replacing?.projectId === id ? replacing.dependencyOf : dependencyOf
				})
			);
		}
	} catch (e) {
		// never delete the file an update is replacing: it is still the installed one
		const keep = replacing ? join(serverDir(inst.id), replacing.file) : null;
		for (const f of written) if (f !== keep) rmSync(f, { force: true });
		throw e;
	}

	saveMods(rows, replacing);
	// the new file is in place and recorded; drop the old one unless it was overwritten
	if (replacing && !rows.some((r) => r.file === replacing.file))
		rmSync(join(serverDir(inst.id), replacing.file), { force: true });

	return {
		installed: rows.map((r) => ({ title: r.title, version: r.versionNumber })),
		skipped: skipped.map((id) => projects.get(id)?.title ?? id)
	};
}

export type ModApplyResult = {
	installed: { title: string; version: string }[];
	skipped: string[];
	blocked?: BlockedCurseForgeFile[];
};

/** Downloads planned CurseForge files (or writes verified manual uploads) and records them. */
async function applyCurseForge(
	inst: Instance,
	{ planned, skipped }: Awaited<ReturnType<typeof planCurseForgeMods>>,
	progress: Report,
	replacing?: InstalledMod,
	uploads?: SuppliedUpload[]
): Promise<ModApplyResult> {
	const modIds = [...planned.keys(), ...skipped].map(parseCurseForgeId);
	const projects = new Map((await curseforge.getMods(modIds)).map((m) => [String(m.id), m]));
	const folder = modSupport(inst.loader).folder;

	// Resolve download URLs up front so any third-party-disabled files are reported before writing
	const urls = new Map<string, string>();
	const blocked: BlockedCurseForgeFile[] = [];
	for (const [id, { file }] of planned) {
		const filename = validateCurseForgeFileName(file);
		const url = file.downloadUrl ?? (await curseforge.getFileDownloadUrl(file.modId, file.id));
		if (url) {
			urls.set(id, url);
		} else {
			const project = projects.get(id);
			blocked.push({
				projectId: id,
				fileId: String(file.id),
				title: project?.name ?? filename,
				fileName: filename,
				manualUrl: project
					? curseforge.manualDownloadUrl(project.slug, file.id, project.classId)
					: 'https://www.curseforge.com/minecraft/mc-mods',
				fingerprint: file.fileFingerprint,
				sha1: curseforgeSha1(file) ?? null
			});
		}
	}

	if (blocked.length && !uploads?.length) {
		return { installed: [], skipped: [], blocked };
	}

	const supplied = blocked.length
		? matchSuppliedFiles(blocked, uploads!)
		: new Map<string, Uint8Array>();

	mkdirSync(join(serverDir(inst.id), folder), { recursive: true });

	const written: string[] = [];
	const rows: ReturnType<typeof modRow>[] = [];
	try {
		for (const [id, { file, dependencyOf }] of planned) {
			const filename = validateCurseForgeFileName(file);
			const rel = `${folder}/${filename}`;
			const dest = join(serverDir(inst.id), rel);
			if (
				rel !== replacing?.file &&
				((await Bun.file(dest).exists()) || (await Bun.file(disabledPath(dest)).exists()))
			)
				throw new Error(`${rel} already exists`);

			const project = projects.get(id);
			const title = project?.name ?? filename;
			const manualBytes = supplied.get(id);
			if (manualBytes) {
				progress(`Saving ${title}`);
				await Bun.write(dest, manualBytes);
			} else {
				const url = urls.get(id)!;
				const sha1 = curseforgeSha1(file);
				const label = `Downloading ${title}`;
				progress(label);
				await downloadFile(
					dest,
					{ url, hash: sha1 ? { algo: 'sha1', value: sha1 } : undefined },
					(done, total) => progress(label, { done, total, bytes: true })
				);
			}
			written.push(dest);
			rows.push(
				modRow({
					instanceId: inst.id,
					source: 'curseforge',
					projectId: id,
					version: { id: String(file.id), version_number: file.displayName || file.fileName },
					project: project
						? {
								title: project.name,
								icon_url: project.logo?.thumbnailUrl ?? project.logo?.url ?? null
							}
						: undefined,
					file: rel,
					url: project?.links?.websiteUrl ?? null,
					hash: String(file.fileFingerprint),
					dependencyOf: replacing?.projectId === id ? replacing.dependencyOf : dependencyOf
				})
			);
		}
	} catch (e) {
		const keep = replacing ? join(serverDir(inst.id), replacing.file) : null;
		for (const f of written) if (f !== keep) rmSync(f, { force: true });
		throw e;
	}

	saveMods(rows, replacing);
	if (replacing && !rows.some((r) => r.file === replacing.file))
		rmSync(join(serverDir(inst.id), replacing.file), { force: true });

	return {
		installed: rows.map((r) => ({ title: r.title, version: r.versionNumber })),
		skipped: skipped.map((id) => projects.get(id)?.name ?? id)
	};
}

/** Every version of a project that runs on this instance, newest first. */
export async function listModVersions(
	instanceId: number,
	projectId: string,
	source: ModSource = 'modrinth'
) {
	const inst = instanceRow(instanceId);
	const target = modTarget(inst);
	return source === 'curseforge'
		? (await compatibleCurseForgeFiles(target, projectId)).map(curseforgeVersionChoice)
		: (await compatibleVersions(target, projectId)).map(versionChoice);
}

export async function install(
	instanceId: number,
	projectId: string,
	versionId?: string,
	source: ModSource = 'modrinth',
	uploads?: SuppliedUpload[]
): Promise<ModApplyResult> {
	instanceRow(instanceId);
	return run(instanceId, 'write', async (inst, { progress }) => {
		const installed = listInstalled(instanceId);
		if (installed.some((m) => m.source === source && m.projectId === projectId))
			throw new Error('Already installed');
		progress('Finding the mod and what it needs');
		if (source === 'curseforge') {
			const target = modTarget(inst);
			const chosen = versionId
				? await resolveCurseForgeFile(target, projectId, versionId)
				: undefined;
			const have = new Set(
				installed.filter((m) => m.source === 'curseforge').map((m) => m.projectId)
			);
			return applyCurseForge(
				inst,
				await planCurseForgeMods(target, have, projectId, { root: chosen }),
				progress,
				undefined,
				uploads
			);
		}
		const chosen = versionId
			? await resolveVersion(modTarget(inst), projectId, versionId)
			: undefined;
		return apply(inst, await plan(inst, projectId, chosen), progress);
	});
}

export type ModUpdate = {
	modId: number;
	versionId: string;
	versionNumber: string;
};

/** Newer releases for installed Modrinth and CurseForge mods. */
export async function checkUpdates(instanceId: number): Promise<ModUpdate[]> {
	const inst = instanceRow(instanceId);
	const target = modTarget(inst);
	const installed = listInstalled(instanceId);
	const mrRows = installed.filter((m) => m.source === 'modrinth' && m.hash);
	const cfRows = installed.filter((m) => m.source === 'curseforge');

	const [mrLatest, cfUpdates] = await Promise.all([
		latestVersions(
			target,
			mrRows.map((r) => r.hash!)
		),
		cfRows.length && curseforge.curseForgeKeyStatus().configured
			? checkCurseForgeUpdates(target, cfRows)
			: Promise.resolve<ModUpdate[]>([])
	]);

	const mrUpdates = mrRows.flatMap((row) => {
		const v = mrLatest[row.hash!];
		// betas and alphas are never offered as updates
		if (!v || v.id === row.versionId || v.version_type !== 'release') return [];
		return [{ modId: row.id, versionId: v.id, versionNumber: v.version_number }];
	});
	return [...mrUpdates, ...cfUpdates];
}

/** Moves an installed mod to its newest release, or to a chosen version (including older ones). */
export async function update(
	instanceId: number,
	modId: number,
	versionId?: string,
	uploads?: SuppliedUpload[]
): Promise<ModApplyResult> {
	instanceRow(instanceId);
	return run(instanceId, 'write', async (inst, { progress }) => {
		const installed = listInstalled(instanceId);
		const row = installed.find((m) => m.id === modId);
		if (!row) throw new Error('Not installed');
		progress(`Finding the new version of ${row.title}`);
		const mod = modTarget(inst);

		if (row.source === 'curseforge') {
			const target = await resolveCurseForgeFile(mod, row.projectId, versionId);
			if (String(target.id) === row.versionId)
				throw new Error(versionId ? 'Already on that version' : 'Already up to date');
			const have = new Set(
				installed.filter((m) => m.source === 'curseforge').map((m) => m.projectId)
			);
			const result = await applyCurseForge(
				inst,
				await planCurseForgeMods(mod, have, row.projectId, { root: target }),
				progress,
				row,
				uploads
			);
			if (result.installed.length && !row.enabled) setEnabled(instanceId, row.id, false);
			return result;
		}

		if (!row.hash) throw new Error('Not installed');
		const target = versionId
			? await resolveVersion(mod, row.projectId, versionId)
			: (await latestVersions(mod, [row.hash]))[row.hash];
		if (!target || target.id === row.versionId)
			throw new Error(versionId ? 'Already on that version' : 'Already up to date');
		const result = await apply(inst, await plan(inst, row.projectId, target), progress, row);
		// an update must not quietly switch a disabled mod back on
		if (!row.enabled) setEnabled(instanceId, row.id, false);
		return result;
	});
}

/** Turns a mod on or off by renaming its file; the server picks the change up on its next start. */
export function setEnabled(instanceId: number, modId: number, enabled: boolean) {
	assertWritable(instanceId);
	const row = db
		.select()
		.from(installedMods)
		.where(and(eq(installedMods.id, modId), eq(installedMods.instanceId, instanceId)))
		.get();
	if (!row) throw new Error('Not installed');
	setFileEnabled(instanceId, row.file, enabled);
}

export function remove(instanceId: number, modId: number) {
	assertWritable(instanceId);
	const row = db
		.select()
		.from(installedMods)
		.where(and(eq(installedMods.id, modId), eq(installedMods.instanceId, instanceId)))
		.get();
	if (!row) throw new Error('Not installed');
	// `file` is stored relative to the server folder and was validated when written
	rmSync(join(serverDir(instanceId), row.file), { force: true });
	removeRow(row.id);
}

/** A jar in the mods (or plugins) folder that the panel did not install, such as one uploaded in Files. */
export type LocalMod = {
	/** path relative to the server folder, e.g. mods/journeymap.jar.disabled */
	file: string;
	/** the file name without .jar and .disabled */
	name: string;
	enabled: boolean;
};

const isJar = (name: string) => enabledPath(name).endsWith('.jar');

/** The untracked jars in the instance's mods or plugins folder, by name; only that folder, not below it. */
export function listLocal(instanceId: number): LocalMod[] {
	const { folder } = modSupport(instanceRow(instanceId).loader);
	const dir = join(serverDir(instanceId), folder);
	if (!existsSync(dir)) return [];
	const tracked = new Set(listInstalled(instanceId).map((m) => enabledPath(m.file)));
	return readdirSync(dir, { withFileTypes: true })
		.filter((entry) => entry.isFile() && isJar(entry.name))
		.map((entry) => {
			const enabled = !isDisabled(entry.name);
			const jar = enabledPath(entry.name);
			return { file: `${folder}/${entry.name}`, jar: `${folder}/${jar}`, enabled };
		})
		.filter((m) => !tracked.has(m.jar))
		.map(({ file, jar, enabled }) => ({ file, name: jar.slice(folder.length + 1, -4), enabled }))
		.sort((a, b) => a.name.localeCompare(b.name));
}

/** The untracked jar `file` names, checked: a bare jar name in the mods folder that the panel does not track. */
function localJar(instanceId: number, file: string) {
	const local = listLocal(instanceId).find((m) => m.file === file);
	if (!local) throw new Error(`${file} is not an untracked jar in this server's mods folder`);
	return local;
}

/** Turns an untracked jar on or off by renaming it, as `setEnabled` does for installed mods. */
export function setLocalEnabled(instanceId: number, file: string, enabled: boolean) {
	assertWritable(instanceId);
	localJar(instanceId, file);
	setFileEnabled(instanceId, file, enabled);
}

/** Deletes an untracked jar. */
export function removeLocal(instanceId: number, file: string) {
	assertWritable(instanceId);
	localJar(instanceId, file);
	rmSync(join(serverDir(instanceId), file), { force: true });
}

/** Fills in where mods run for rows recorded before that was kept; returns how many it filled. */
export async function backfillSides(instanceId: number) {
	const unknown = listInstalled(instanceId).filter(
		(m) => m.source === 'modrinth' && (m.clientSide === null || m.serverSide === null)
	);
	if (!unknown.length) return 0;
	const sides = await projectSides(unknown.map((m) => m.projectId));
	let filled = 0;
	for (const mod of unknown) {
		const found = sides.get(mod.projectId);
		if (!found) continue;
		setSides(mod.id, found);
		filled++;
	}
	return filled;
}
