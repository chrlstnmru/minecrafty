// Server folder path policy: protected install files, files the server rewrites on stop, world
// folders that cannot change while the server runs, and host code that only the owner may write.
import type { Actor } from '#lib/roles/server/access.js';

// at the root of the server folder, compared without regard to case
const ROOT_FILES = new Set([
	'server.jar',
	'fabric-server-launch.jar',
	'quilt-server-launch.jar',
	'eula.txt',
	'run.sh',
	'run.bat'
]);
const ROOT_FOLDERS = new Set(['libraries']);
const FORGE_LAUNCHER = /^forge-.*\.jar$/;

// the server keeps these in memory and writes them back, so an edit made while it runs is lost
const REWRITTEN_ON_STOP = new Set([
	'server.properties',
	'ops.json',
	'whitelist.json',
	'banned-players.json',
	'banned-ips.json'
]);

const CODE_EXTENSIONS = /\.(jar|class|sh|bat|cmd|ps1|exe|dll|so|dylib)$/;
// Forge and NeoForge read extra JVM arguments from this file at the root of the server
const CODE_NAMES = new Set(['user_jvm_args.txt']);

// Windows and macOS ignore case and trailing dots/spaces
const fold = (segment: string) =>
	segment
		.normalize('NFC')
		.toLowerCase()
		.replace(/[. ]+$/, '');

const segments = (rel: string) => rel.replaceAll('\\', '/').split('/').filter(Boolean);

/** Whether a path (relative to the server folder) is, or is inside, a protected entry. */
export function isProtected(rel: string) {
	const [first] = segments(rel).map(fold);
	if (!first) return false;
	return ROOT_FILES.has(first) || ROOT_FOLDERS.has(first) || FORGE_LAUNCHER.test(first);
}

/** Throws a message for the user when `rel` is protected. */
export function assertMutable(rel: string, action: string) {
	if (isProtected(rel))
		throw new Error(`${segments(rel)[0]} is part of the server install and cannot be ${action}`);
}

export const isRewrittenOnStop = (rel: string) => {
	const parts = segments(rel);
	return parts.length === 1 && REWRITTEN_ON_STOP.has(fold(parts[0]));
};

/** Whether a path is, or is inside, one of the world folders (`level-name`, plus its Nether and End). */
export function isWorldPath(rel: string, levelName: string) {
	const [first] = segments(rel).map(fold);
	if (!first) return false;
	const level = fold(levelName);
	return first === level || first === `${level}_nether` || first === `${level}_the_end`;
}

/** Changing a world under a running server corrupts it; refuse until the server is stopped. */
export function assertWorldIdle(rel: string, levelName: string, running: boolean, action: string) {
	if (running && isWorldPath(rel, levelName))
		throw new Error(`Stop the server before ${action} the world`);
}

/** Whether the last segment of a path is a file the server would run as code. */
export function isHostCode(rel: string) {
	const name = segments(rel).at(-1);
	if (!name) return false;
	const folded = fold(name);
	return CODE_EXTENSIONS.test(folded) || CODE_NAMES.has(folded);
}

/** Throws a message for the user when someone other than the owner would add or change code. */
export function assertMayWriteCode(actor: Actor, rel: string) {
	if (actor.role !== 'owner' && isHostCode(rel))
		throw new Error(
			`Only the owner may add or change ${segments(rel).at(-1)}: the server runs it as code on this machine`
		);
}
