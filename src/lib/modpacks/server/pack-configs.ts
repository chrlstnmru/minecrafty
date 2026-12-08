import { existsSync, mkdirSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';

import type { ZipEntry } from '#lib/server/zip-writer.js';

import { CONFIG_SIDES, inSide, isSide } from '#lib/config-sides.js';
import { assertEditableSize, decodeText } from '#lib/editable.js';
import { applyChanges, sha1, type Changes } from '#lib/files/server/change-set.js';
import { cleanPath, under } from '#lib/paths.js';

import { bump, packDir, requirePack } from './local-packs';
import { safeJoin } from './mrpack';

// Config and override folder I/O for builder packs (overrides/, server-overrides/, client-overrides/).

type OverrideFile = { path: string; size: number };

/** The absolute path of a config file or folder, by its path with its folder (`overrides/config/a.toml`). */
export function configPath(packId: number, rel: string) {
	if (!inSide(rel)) throw new Error(`${rel || 'That'} is not inside ${CONFIG_SIDES.join(', ')}`);
	return safeJoin(packDir(packId), rel);
}

/** The pack's config files, by path with their folder (`server-overrides/config/a.toml`). */
export function listOverrides(packId: number): OverrideFile[] {
	const found: OverrideFile[] = [];
	const walk = (dir: string, prefix: string) => {
		if (!existsSync(dir)) return;
		for (const entry of readdirSync(dir, { withFileTypes: true })) {
			const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
			if (entry.isDirectory()) walk(join(dir, entry.name), rel);
			else found.push({ path: rel, size: statSync(join(dir, entry.name)).size });
		}
	};
	for (const side of CONFIG_SIDES) walk(join(packDir(packId), side), side);
	return found.sort((a, b) => a.path.localeCompare(b.path));
}

/**
 * Stores config files, by path with their folder, as one new revision. Every path is checked before
 * the first is written, so a path outside the three folders refuses the lot.
 */
export async function saveOverrides(packId: number, files: { rel: string; bytes: Uint8Array }[]) {
	requirePack(packId);
	const dests = files.map(({ rel }) => configPath(packId, rel));
	for (const [index, { bytes }] of files.entries()) {
		mkdirSync(dirname(dests[index]), { recursive: true });
		await Bun.write(dests[index], bytes);
	}
	if (files.length) bump(packId);
}

function overrideFile(packId: number, rel: string) {
	requirePack(packId);
	const dest = configPath(packId, rel);
	const stat = existsSync(dest) ? statSync(dest) : undefined;
	if (stat && !stat.isFile()) throw new Error('Not a file');
	return { dest, stat };
}

/** A config file as text. `hash` is what `applyOverrideChanges` takes back, to spot a change made meanwhile. */
export function readOverrideText(packId: number, rel: string) {
	const { dest, stat } = overrideFile(packId, rel);
	if (!stat) throw new Error('Config file not found');
	assertEditableSize(stat.size);
	const bytes = readFileSync(dest);
	return { content: decodeText(bytes), size: stat.size, hash: sha1(bytes) };
}

/** Slashes tidied, repeats dropped, and an item inside another chosen folder left to that folder. */
function topLevel(paths: string[]) {
	const clean = [...new Set(paths.map(cleanPath).filter(Boolean))];
	return clean.filter((p) => !clean.some((q) => q !== p && under(p, q)));
}

/** Refuses a change outside the three config folders, or to one of them itself. */
function assertConfigPath(path: string, how: string) {
	if (isSide(path)) throw new Error(`${path} is always there and cannot be ${how}`);
	if (!inSide(path)) throw new Error(`Config files go in ${CONFIG_SIDES.join(', ')}`);
}

/**
 * Applies a set of changes to the config files together, as one revision, all or none (see
 * `applyChanges`; a pack's moves name each file). Paths carry their folder, and nothing may land
 * outside the three folders or move or delete one of them. `check` is asked about every path a
 * file is put at or moved from. Folders left empty are removed, since a pack cannot keep one.
 * Returns how many files changed, and the hash of each written text as it is now.
 */
export async function applyOverrideChanges(
	packId: number,
	changes: Changes,
	check?: (path: string) => void
) {
	requirePack(packId);
	const root = packDir(packId);
	mkdirSync(root, { recursive: true });
	const result = await applyChanges(
		{
			root,
			mayTake: (path, how) => {
				assertConfigPath(path, how);
				// deleting takes nothing in, so only a move away is asked about
				if (how === 'moved') check?.(path);
			},
			mayPlace: (path, files) => {
				assertConfigPath(path, 'replaced');
				files.forEach((file) => check?.(file));
			},
			mayEdit: (path) => {
				assertConfigPath(path, 'edited');
				check?.(path);
			},
			pruneEmpty: true
		},
		changes
	);
	if (result.changed) bump(packId);
	return result;
}

/** The entries of a zip of the chosen files and folders, folders kept as they are in the pack. */
export function exportOverridesZip(packId: number, paths: string[]) {
	const pack = requirePack(packId);
	const chosen = topLevel(paths);
	if (!chosen.length) throw new Error('Choose a file or folder');
	const all = listOverrides(packId);
	const modified = new Date();
	const entries: ZipEntry[] = [];
	for (const rel of chosen) {
		if (!isSide(rel)) configPath(packId, rel);
		const found = all.filter((f) => under(f.path, rel));
		if (!found.length) throw new Error(`There is nothing to download in ${rel}`);
		for (const file of found)
			entries.push({
				kind: 'file',
				name: file.path,
				path: join(packDir(packId), file.path),
				modified
			});
	}
	const safe = pack.name.replace(/[^\w.-]+/g, '-').replace(/^-+|-+$/g, '') || 'modpack';
	return { filename: `${safe}-configs.zip`, entries };
}
