import {
	existsSync,
	lstatSync,
	mkdirSync,
	readFileSync,
	readdirSync,
	realpathSync,
	rmSync,
	statSync
} from 'node:fs';
import { basename, dirname, join, relative } from 'node:path';

import type { Actor } from '#lib/roles/server/access.js';

import { assertEditableSize, decodeText, isEditable, MAX_EDIT_BYTES } from '#lib/editable.js';
import { cleanPath, joinPath } from '#lib/paths.js';
import { assertWritable, run } from '#lib/server/instance-jobs.js';
import { getInstance, serverDir } from '#lib/server/instances.js';
import { isRunning } from '#lib/server/live-server.js';
import { readInstanceProperties } from '#lib/server/server-properties.js';
import { listZipEntries, type ZipSource } from '#lib/server/zip.js';

import { topLevelPaths } from '../file-tree';
import { SMALL_FILE_BYTES } from '../upload-limits';
import { applyChanges, safePath, sha1, type Changes, type ChangeRules } from './change-set';
import {
	assertMayWriteCode,
	assertMutable,
	assertWorldIdle,
	isProtected,
	isRewrittenOnStop,
	isWorldPath
} from './file-policy';
import * as uploads from './uploads';

// Everything the file manager does stays inside an instance's server folder. Every path is
// resolved through `resolveSafe`, which refuses `..`, absolute paths and symlinks pointing out.

export type FileEntry = {
	name: string;
	kind: 'dir' | 'file' | 'link';
	size: number;
	modified: number;
	/** part of the server install: it cannot be deleted, renamed or replaced */
	locked: boolean;
	/** inside a world folder: changing it under a running server corrupts it */
	inWorld: boolean;
	/** the server writes this file back when it stops, so edits made while it runs are lost */
	rewritten: boolean;
};

export { isEditable, MAX_EDIT_BYTES };

function root(instanceId: number) {
	if (!getInstance(instanceId)) throw new Error('Instance not found');
	const dir = serverDir(instanceId);
	mkdirSync(dir, { recursive: true });
	return realpathSync(dir);
}

/**
 * The absolute path for a path relative to the instance's server folder. Throws for anything
 * that would land outside it, including through a symlink (checked on the deepest part that
 * already exists, so creating new files works too).
 */
export function resolveSafe(instanceId: number, rel: string) {
	return safePath(root(instanceId), rel);
}

/** The world folder's name from server.properties (`world` when unset). */
function levelName(instanceId: number) {
	try {
		return readInstanceProperties(instanceId)['level-name'] || 'world';
	} catch {
		return 'world';
	}
}

/** Refuses to change the world (delete, rename, replace files in it) while the server runs. */
export async function assertWorldStopped(instanceId: number, rel: string, action: string) {
	const { rel: normalized } = resolveSafe(instanceId, rel);
	if (!isWorldPath(normalized, levelName(instanceId))) return;
	assertWorldIdle(normalized, levelName(instanceId), await isRunning(instanceId), action);
}

export function listDirectory(instanceId: number, rel: string) {
	const { absolute, rel: normalized } = resolveSafe(instanceId, rel);
	if (!statSync(absolute).isDirectory()) throw new Error('Not a folder');

	const level = levelName(instanceId);
	const entries: FileEntry[] = readdirSync(absolute).map((name) => {
		const stat = lstatSync(join(absolute, name));
		return {
			name,
			kind: stat.isSymbolicLink() ? 'link' : stat.isDirectory() ? 'dir' : 'file',
			size: stat.isDirectory() ? 0 : stat.size,
			modified: stat.mtimeMs,
			locked: isProtected(join(normalized, name)),
			inWorld: isWorldPath(join(normalized, name), level),
			rewritten: isRewrittenOnStop(join(normalized, name))
		};
	});
	entries.sort(
		(a, b) =>
			Number(b.kind === 'dir') - Number(a.kind === 'dir') ||
			a.name.localeCompare(b.name, undefined, { sensitivity: 'base', numeric: true })
	);
	return { path: normalized, entries };
}

export function readTextFile(instanceId: number, rel: string) {
	const { absolute } = resolveSafe(instanceId, rel);
	const stat = statSync(absolute);
	if (!stat.isFile()) throw new Error('Not a file');
	assertEditableSize(stat.size);
	const bytes = readFileSync(absolute);
	return { content: decodeText(bytes), size: stat.size, modified: stat.mtimeMs, hash: sha1(bytes) };
}

/** A new name may not carry a path: it is one entry in one folder. */
function checkName(name: string) {
	if (!name || name === '.' || name === '..' || /[\\/\0]/.test(name) || name.length > 255)
		throw new Error('Use a plain file name, without slashes');
	return name;
}

/** The path of a new entry named `name` in `folder`; the name must be one plain name. */
export function entryPath(folder: string, name: string) {
	checkName(name);
	const parent = cleanPath(folder);
	return joinPath(parent === '.' ? '' : parent, name);
}

export function makeDirectory(instanceId: number, parentRel: string, name: string) {
	const { absolute, rel } = resolveSafe(instanceId, join(parentRel, checkName(name)));
	assertMutable(rel, 'replaced');
	if (existsSync(absolute)) throw new Error(`${name} already exists`);
	mkdirSync(absolute, { recursive: true });
}

// What a person may do to the server folder. Every change goes through `applyFileChanges`, which
// applies each rule that change is subject to, so a route cannot forget one: protected install
// files, code files for the owner alone, a world left alone while the server runs, and no changes
// while a restore or an install or update is working on the folder.

export function addFolder(instanceId: number, parentRel: string, name: string) {
	assertWritable(instanceId);
	makeDirectory(instanceId, parentRel, name);
}

/** The rules for `actor` changing an instance's server folder. */
function instanceRules(actor: Actor, instanceId: number): ChangeRules {
	return {
		root: root(instanceId),
		mayTake: async (path, how) => {
			assertMutable(path, how);
			await assertWorldStopped(instanceId, path, how === 'moved' ? 'moving from' : 'deleting from');
		},
		mayPlace: async (path, files) => {
			assertMutable(path, 'replaced');
			await assertWorldStopped(instanceId, path, 'moving into');
			for (const file of files) assertMayWriteCode(actor, file);
		},
		mayEdit: (path) => assertMayWriteCode(actor, path)
	};
}

/**
 * Applies moves, deletes and text writes to the server folder together, all or none (see
 * `applyChanges`). An existing protected file such as eula.txt may be edited, never moved,
 * deleted or replaced.
 */
export async function applyFileChanges(
	actor: Actor,
	instanceId: number,
	changes: Partial<Changes>
) {
	assertWritable(instanceId);
	return applyChanges(instanceRules(actor, instanceId), {
		moves: changes.moves ?? [],
		deletes: changes.deletes ?? [],
		writes: changes.writes ?? []
	});
}

/** The files and folders chosen, tidied, without one inside another that is chosen too. */
export function chosenPaths(paths: string[]) {
	const chosen = topLevelPaths(paths.map(cleanPath));
	if (!chosen.length) throw new Error('Choose a file or folder');
	return chosen;
}

/** Moving these into `folder` ('' is the server folder), each keeping its name; those already there stay. */
export function movesInto(paths: string[], folder: string) {
	const into = cleanPath(folder);
	return chosenPaths(paths)
		.map((from) => ({ from, to: joinPath(into, basename(from)) }))
		.filter((move) => move.from !== move.to);
}

const exists = (absolute: string) => {
	try {
		lstatSync(absolute);
		return true;
	} catch {
		return false;
	}
};

/** The entries of a zip of the chosen files and folders, named by their path in the server folder. */
export function describeSelection(instanceId: number, paths: string[]) {
	const chosen = chosenPaths(paths);
	const entries: ZipSource[] = [];
	for (const rel of chosen) {
		const { absolute, rel: normalized } = resolveSafe(instanceId, rel);
		if (!exists(absolute)) throw new Error(`${rel} not found`);
		const stat = lstatSync(absolute);
		if (stat.isFile()) {
			entries.push({ kind: 'file', name: normalized, path: absolute, modified: stat.mtime });
		} else if (stat.isDirectory()) {
			entries.push({ kind: 'dir', name: normalized, modified: stat.mtime });
			for (const entry of listZipEntries(absolute))
				entries.push({ ...entry, name: `${normalized}/${entry.name}` });
		}
	}
	return { entries, name: 'files.zip' };
}

/** Starts a chunked upload after checking busy state, host code, protected files and world state. */
export async function beginUpload(
	actor: Actor,
	instanceId: number,
	dirRel: string,
	relPath: string,
	size: number
) {
	assertWritable(instanceId);
	assertMayWriteCode(actor, relPath);
	const target = uploadTarget(instanceId, dirRel, relPath);
	await assertWorldStopped(instanceId, target.rel, 'uploading into');
	return uploads.stageUpload({
		instanceId,
		userId: actor.id,
		dirRel,
		relPath,
		size,
		shown: target.shown
	});
}

/** Places a finished chunked upload into the server folder while holding a write job. */
export async function finishUpload(actor: Actor, instanceId: number, uploadId: string) {
	return uploads.commitUpload(uploadId, instanceId, actor.id, ({ dirRel, relPath }, moveTo) =>
		run(instanceId, 'write', async () => {
			assertMayWriteCode(actor, relPath);
			// checked again now: a link could have appeared in the target folder since the upload began
			const target = uploadTarget(instanceId, dirRel, relPath);
			await assertWorldStopped(instanceId, target.rel, 'uploading into');
			prepareTarget(instanceId, target);
			moveTo(target.absolute);
			return target.shown;
		})
	);
}

/**
 * Saves small uploaded files below `dirRel`. All or nothing as far as the rules go: the batch is
 * refused before any of it is written. `onSaved` hears of each file as it lands.
 */
export async function uploadFiles(
	actor: Actor,
	instanceId: number,
	dirRel: string,
	items: { file: File; path: string }[],
	onSaved: (relPath: string) => void
) {
	for (const item of items) assertMayWriteCode(actor, item.path);
	await run(instanceId, 'write', async (_, { progress }) => {
		for (const { file, path } of items) {
			if (file.size > SMALL_FILE_BYTES * 2)
				throw new Error(`${file.name} is too large for this route, it should be sent in pieces`);
			const target = uploadTarget(instanceId, dirRel, path);
			if (existsSync(target.absolute) && !statSync(target.absolute).isFile())
				throw new Error(`${target.shown} is a folder`);
			await assertWorldStopped(instanceId, target.rel, 'uploading into');
		}
		for (const [done, { file, path }] of items.entries()) {
			progress('Uploading files', { done, total: items.length });
			await saveUpload(instanceId, dirRel, file, path);
			onSaved(path);
		}
	});
}

/**
 * Where an uploaded file goes: `relPath` is its path inside a dropped folder (`pack/mods/a.jar`),
 * created below `dirRel`. Every part must be a plain name, so it can never climb out, and the
 * result is checked through symlinks. Used by both small-file and chunked uploads.
 */
function uploadTarget(instanceId: number, dirRel: string, relPath: string) {
	const { absolute: dir, base } = resolveSafe(instanceId, dirRel);
	if (!statSync(dir).isDirectory()) throw new Error('Not a folder');

	const raw = relPath.replaceAll('\\', '/');
	// same rule as every other path here: relative to the folder, never absolute
	if (raw.startsWith('/') || /^[a-zA-Z]:/.test(raw)) throw new Error('That path is not allowed');
	const parts = raw.split('/').filter(Boolean);
	if (!parts.length) throw new Error('The file has no name');
	for (const part of parts) checkName(part);

	const target = resolveSafe(instanceId, join(relative(base, dir), ...parts));
	assertMutable(target.rel, 'replaced');
	return { ...target, shown: parts.join('/') };
}

/** Creates the folders a target needs, then checks again: one of them could be a link pointing out. */
function prepareTarget(instanceId: number, target: ReturnType<typeof uploadTarget>) {
	mkdirSync(dirname(target.absolute), { recursive: true });
	resolveSafe(instanceId, target.rel);
	if (existsSync(target.absolute) && !statSync(target.absolute).isFile())
		throw new Error(`${target.shown} is a folder`);
}

/** Saves a small uploaded file into a folder, replacing a file of the same name. */
export async function saveUpload(instanceId: number, dirRel: string, file: File, relPath?: string) {
	if (file.size > SMALL_FILE_BYTES * 2)
		throw new Error(`${file.name} is too large for this route, it should be sent in pieces`);
	const target = uploadTarget(instanceId, dirRel, relPath ?? file.name);
	prepareTarget(instanceId, target);

	// Kit's lazily read upload must be streamed: handed to Bun.write as is, it is written as text
	await Bun.write(target.absolute, new Response(file.stream()));
	if (statSync(target.absolute).size !== file.size) {
		rmSync(target.absolute, { force: true });
		throw new Error(`${target.shown} was not received completely, try again`);
	}
	return target.shown;
}

/** What a download of this path is: a file as it is, or a folder as a zip of its contents. */
export function describeDownload(instanceId: number, rel: string) {
	const { absolute, base } = resolveSafe(instanceId, rel);
	const stat = statSync(absolute);
	if (stat.isFile()) return { kind: 'file' as const, path: absolute, name: basename(absolute) };
	if (!stat.isDirectory()) throw new Error('Nothing to download');

	const entries = listZipEntries(absolute);
	return {
		kind: 'folder' as const,
		entries,
		name: `${absolute === base ? 'server' : basename(absolute)}.zip`
	};
}
