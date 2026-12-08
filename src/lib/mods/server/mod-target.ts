import { basename } from 'node:path';

import { modSupport } from '#lib/mods/mod-support.js';
import * as modrinth from '#lib/server/modrinth.js';

// What can run on an instance or in a pack: mods/plugins (with loader fallback such as Quilt ->
// Fabric) and resource packs / Server packs (Minecraft version only). Callers build a target once
// and pass it here instead of talking to Modrinth's loader or facet rules directly.

export type ModTarget = {
	kind: 'mod' | 'resourcepack';
	/** the loader name shown in errors, or null for resource packs */
	loader: string | null;
	/** the loader names Modrinth should match */
	loaders: string[];
	plugins: boolean;
	mcVersion: string;
};

/** Where Modrinth data comes from: the HTTP adapter, or a fake in a test. */
export type ModrinthSource = Pick<
	typeof modrinth,
	'searchProjects' | 'listVersions' | 'getVersion' | 'latestVersions' | 'getProjects'
>;

export type Planned = { version: modrinth.ModrinthVersion; dependencyOf: string | null };

export type Sides = { clientSide: string; serverSide: string };

export function modTarget({ loader, mcVersion }: { loader: string; mcVersion: string }): ModTarget {
	const support = modSupport(loader);
	return {
		kind: 'mod',
		loader,
		loaders: support.loaders,
		plugins: support.noun === 'plugin',
		mcVersion
	};
}

export function resourcePackTarget({ mcVersion }: { mcVersion: string }): ModTarget {
	return {
		kind: 'resourcepack',
		loader: null,
		loaders: [],
		plugins: false,
		mcVersion
	};
}

/** One version as the version pickers show it. */
export const versionChoice = (v: modrinth.ModrinthVersion) => ({
	id: v.id,
	versionNumber: v.version_number,
	versionType: v.version_type,
	publishedAt: v.date_published
});

/** Prefers a stable release over betas and alphas; versions arrive newest first. */
export const pickVersion = (versions: modrinth.ModrinthVersion[]) =>
	versions.find((v) => v.version_type === 'release') ?? versions[0];

/**
 * The file to download for a version. When `extension` is given, the name is checked to be a plain
 * file name with that extension so it is safe to join onto a folder path; pass `null` when only
 * the download URL is used.
 */
export function pickFile(version: modrinth.ModrinthVersion, extension: string | null = '.jar') {
	const file = version.files.find((f) => f.primary) ?? version.files[0];
	if (!file) throw new Error(`Version ${version.version_number} has no files`);
	if (extension === null) return file;
	const name = basename(file.filename);
	if (name !== file.filename || name.startsWith('.') || !name.endsWith(extension))
		throw new Error(`Refusing unexpected file name "${file.filename}"`);
	return { ...file, filename: name };
}

export async function searchTarget(
	target: ModTarget,
	query: string,
	limit: number,
	source: Pick<ModrinthSource, 'searchProjects'> = modrinth
) {
	const res = await source.searchProjects(
		target.kind === 'resourcepack'
			? { query, loaders: [], type: 'resourcepack', mc: target.mcVersion, limit }
			: { query, loaders: target.loaders, plugins: target.plugins, mc: target.mcVersion, limit }
	);
	return { hits: res.hits, total: res.total_hits };
}

/** Every version of a project that fits this target, newest first. */
export const compatibleVersions = (
	target: ModTarget,
	projectId: string,
	source: Pick<ModrinthSource, 'listVersions'> = modrinth
) => source.listVersions(projectId, target.loaders, target.mcVersion);

const noVersionMessage = (target: ModTarget) =>
	target.kind === 'resourcepack'
		? `No version for Minecraft ${target.mcVersion} was found`
		: `No ${target.loader} version for Minecraft ${target.mcVersion} was found`;

const incompatibleVersionMessage = (target: ModTarget) =>
	target.kind === 'resourcepack'
		? `That version is not for Minecraft ${target.mcVersion}`
		: `That version does not run on ${target.loader} ${target.mcVersion}`;

/**
 * Looks up a single compatible version: the chosen `versionId` if given, else the newest release
 * (falling back to the newest). Throws if no compatible version matches.
 */
export async function resolveVersion(
	target: ModTarget,
	projectId: string,
	versionId?: string,
	source: Pick<ModrinthSource, 'listVersions'> = modrinth
) {
	const versions = await compatibleVersions(target, projectId, source);
	const version = versionId ? versions.find((v) => v.id === versionId) : pickVersion(versions);
	if (!version)
		throw new Error(versionId ? incompatibleVersionMessage(target) : noVersionMessage(target));
	return version;
}

/**
 * Works out which versions to add: the project plus every required dependency whose project is not
 * in `have`. A dependency with no compatible version is skipped; the project itself with none is an
 * error. `root` is a version chosen up front (a pinned version, or the new version of a mod that is
 * already present); the project is planned even when `have` lists it.
 */
export async function planMods(
	target: ModTarget,
	have: ReadonlySet<string>,
	projectId: string,
	opts: {
		root?: modrinth.ModrinthVersion;
		source?: Pick<ModrinthSource, 'getVersion' | 'listVersions'>;
	} = {}
) {
	const { root, source = modrinth } = opts;
	const present = new Set(have);
	if (root) present.delete(projectId);
	const planned = new Map<string, Planned>();
	const skipped: string[] = [];
	const queue: { projectId: string | null; versionId: string | null; parent: string | null }[] = [
		{ projectId, versionId: root?.id ?? null, parent: null }
	];

	while (queue.length) {
		const next = queue.shift()!;
		let version: modrinth.ModrinthVersion | undefined;
		if (root && next.versionId === root.id) version = root;
		else if (next.versionId) version = await source.getVersion(next.versionId);
		else if (next.projectId)
			version = pickVersion(await compatibleVersions(target, next.projectId, source));
		const id = next.projectId ?? version?.project_id;
		if (!id || present.has(id) || planned.has(id)) continue;

		if (!version) {
			if (!next.parent) throw new Error(noVersionMessage(target));
			skipped.push(id);
			continue;
		}
		planned.set(id, { version, dependencyOf: next.parent });
		for (const dep of version.dependencies) {
			if (dep.dependency_type === 'required')
				queue.push({ projectId: dep.project_id, versionId: dep.version_id, parent: id });
		}
	}
	return { planned, skipped };
}

/** Newest compatible version for each file hash (sha512), keyed by hash. */
export function latestVersions(
	target: ModTarget,
	hashes: string[],
	source: Pick<ModrinthSource, 'latestVersions'> = modrinth
) {
	if (!hashes.length) return Promise.resolve<Record<string, modrinth.ModrinthVersion>>({});
	return source.latestVersions(hashes, target.loaders, target.mcVersion);
}

/** Where each project says it runs, by project id. Projects Modrinth no longer lists are absent. */
export async function projectSides(
	projectIds: string[],
	source: Pick<ModrinthSource, 'getProjects'> = modrinth
) {
	const sides = new Map<string, Sides>();
	if (!projectIds.length) return sides;
	for (const project of await source.getProjects(projectIds))
		sides.set(project.id, { clientSide: project.client_side, serverSide: project.server_side });
	return sides;
}
