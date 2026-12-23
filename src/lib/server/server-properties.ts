import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import {
	MANAGED_KEYS,
	PROPERTY_KEY,
	propertyFields,
	validateProperty
} from '../server-properties-catalog';
import { assertWritable } from './instance-jobs';
import { getInstance, serverDir } from './instances';

// Instance-keyed reader and writer for server.properties: owns Java .properties escaping,
// managed-key hiding, form/raw-text editing, and write-safety checks across every caller.

// Java .properties escaping: a backslash starts an escape, so a literal one is doubled
const escapeValue = (v: string) => v.replaceAll('\\', '\\\\');
const ESCAPES: Record<string, string> = { t: '\t', n: '\n', r: '\r', f: '\f' };

/** Java's reading of an escape: `\uXXXX`, a control letter, or the character itself (Minecraft writes `\:`). */
const unescapeValue = (v: string) =>
	v.replace(/\\(u[0-9a-fA-F]{4}|.)/g, (_, c: string) =>
		c.length === 5 ? String.fromCharCode(parseInt(c.slice(1), 16)) : (ESCAPES[c] ?? c)
	);

/** The key a line sets, or null for a comment (`#` or `!`), blank line, or line without `=`. */
function keyOf(line: string) {
	if (!line || line.startsWith('#') || line.startsWith('!')) return null;
	const eq = line.indexOf('=');
	return eq > 0 ? line.slice(0, eq) : null;
}

const readLines = (file: string) =>
	existsSync(file) ? readFileSync(file, 'utf8').split(/\r?\n/) : [];

const withoutTrailingBlanks = (lines: string[]) => {
	const out = [...lines];
	while (out.length && !out.at(-1)!.trim()) out.pop();
	return out;
};

const pathFor = (instanceId: number) => join(serverDir(instanceId), 'server.properties');

function fileFor(instanceId: number) {
	if (!getInstance(instanceId)) throw new Error('Instance not found');
	return pathFor(instanceId);
}

function parseFile(file: string): Record<string, string> {
	const out: Record<string, string> = {};
	for (const line of readLines(file)) {
		const key = keyOf(line);
		if (key) out[key] = unescapeValue(line.slice(key.length + 1));
	}
	return out;
}

function mergeFile(file: string, values: Record<string, string | number | boolean>) {
	const pending = new Map(Object.entries(values).map(([k, v]) => [k, escapeValue(String(v))]));
	const out = readLines(file).map((line) => {
		const key = keyOf(line);
		if (key && pending.has(key)) {
			const value = pending.get(key);
			pending.delete(key);
			return `${key}=${value}`;
		}
		return line;
	});
	const trimmed = withoutTrailingBlanks(out);
	for (const [k, v] of pending) trimmed.push(`${k}=${v}`);
	writeFileSync(file, trimmed.join('\n') + '\n');
}

/** Reads every `key=value` pair from the instance's `server.properties` (empty when absent). */
export function readInstanceProperties(instanceId: number): Record<string, string> {
	return parseFile(pathFor(instanceId));
}

/**
 * Merges `values` into the instance's `server.properties`, preserving all other lines and comments.
 * Checks `assertWritable` unless `held: true` (caller already holds a job or start on the instance).
 */
export function setInstanceProperties(
	instanceId: number,
	values: Record<string, string | number | boolean>,
	options?: { held?: boolean }
) {
	if (!options?.held) assertWritable(instanceId);
	mkdirSync(serverDir(instanceId), { recursive: true });
	mergeFile(pathFor(instanceId), values);
}

/** The properties in the file, without the keys the panel manages itself. */
export function getServerProperties(instanceId: number) {
	const file = fileFor(instanceId);
	const values = Object.fromEntries(
		Object.entries(parseFile(file)).filter(([key]) => !MANAGED_KEYS.has(key))
	);
	return { exists: existsSync(file), values };
}

/**
 * Writes the keys whose value differs from what the server would use now: the file's value, or
 * the default for a key it does not have. Keys outside the form can only be edited, not added.
 */
export function saveServerProperties(instanceId: number, changes: Record<string, string>) {
	const file = fileFor(instanceId);
	const current = parseFile(file);
	const toWrite: Record<string, string> = {};

	for (const [key, value] of Object.entries(changes)) {
		if (!PROPERTY_KEY.test(key)) throw new Error(`${key} is not a valid property name`);
		if (MANAGED_KEYS.has(key)) throw new Error(`${key} is managed by the panel`);
		const field = propertyFields.get(key);
		if (!field && !(key in current)) throw new Error(`${key} is not a known property`);
		const problem = validateProperty(key, value, current[key]);
		if (problem) throw new Error(`${key}: ${problem}`);
		if (value !== (current[key] ?? field?.default)) toWrite[key] = value;
	}

	if (!Object.keys(toWrite).length) return;
	assertWritable(instanceId);
	mkdirSync(serverDir(instanceId), { recursive: true });
	mergeFile(file, toWrite);
}

/**
 * The file as text, without the lines of the keys the panel manages: the RCON password must
 * never reach the browser, and the port and resource pack are changed on their own pages.
 */
export function getServerPropertiesText(instanceId: number) {
	const file = fileFor(instanceId);
	const lines = readLines(file).filter((line) => {
		const key = keyOf(line);
		return !key || !MANAGED_KEYS.has(key);
	});
	return { exists: existsSync(file), text: withoutTrailingBlanks(lines).join('\n') + '\n' };
}

/**
 * Replaces the file with this text, checking every line first and writing nothing if one is
 * wrong. The managed lines, which the text never holds, are kept from the file as they are.
 * Returns whether the file changed.
 */
export function saveServerPropertiesText(instanceId: number, text: string) {
	const file = fileFor(instanceId);
	const current = parseFile(file);
	const lines = withoutTrailingBlanks(text.split(/\r?\n/));
	const seen = new Map<string, number>();

	lines.forEach((line, i) => {
		const n = i + 1;
		if (!line.trim() || line.startsWith('#') || line.startsWith('!')) return;
		const key = keyOf(line);
		if (!key) throw new Error(`Line ${n}: write it as key=value, or start it with # for a comment`);
		if (!PROPERTY_KEY.test(key)) throw new Error(`Line ${n}: ${key} is not a valid property name`);
		if (MANAGED_KEYS.has(key))
			throw new Error(`Line ${n}: ${key} is managed by the panel. Remove the line`);
		if (seen.has(key)) throw new Error(`Line ${n}: ${key} is already set on line ${seen.get(key)}`);
		seen.set(key, n);
		const problem = validateProperty(key, unescapeValue(line.slice(key.length + 1)), current[key]);
		if (problem) throw new Error(`Line ${n} (${key}): ${problem}`);
	});

	const managed = readLines(file).filter((line) => {
		const key = keyOf(line);
		return !!key && MANAGED_KEYS.has(key);
	});
	const next = [...lines, ...managed].join('\n') + '\n';
	if (existsSync(file) && readFileSync(file, 'utf8') === next) return false;
	assertWritable(instanceId);
	mkdirSync(serverDir(instanceId), { recursive: true });
	writeFileSync(file, next);
	return true;
}
