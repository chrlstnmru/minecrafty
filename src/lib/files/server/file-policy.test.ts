import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';

import { serverDir } from '#lib/server/instances.js';
import { isRunning } from '#lib/server/live-server.js';
import { addFile, moveEntry, owner, removeEntry, saveFile } from '#test/file-changes.js';
import { makeInstance } from '#test/instance.js';

import {
	assertMayWriteCode,
	assertWorldIdle,
	isHostCode,
	isProtected,
	isRewrittenOnStop,
	isWorldPath
} from './file-policy';
import * as F from './files';

const user = { id: 2, role: 'user' as const };

describe('isProtected', () => {
	it('covers the launcher files and the libraries folder, at the root only', () => {
		for (const p of [
			'server.jar',
			'eula.txt',
			'libraries',
			'libraries/net/x.jar',
			'forge-1.20-47.jar'
		])
			expect(isProtected(p), p).toBe(true);
		for (const p of [
			'mods/server.jar',
			'world',
			'server.properties',
			'forge-notes.txt',
			'config/eula.txt',
			''
		])
			expect(isProtected(p), p).toBe(false);
	});

	it('ignores case, trailing dots and spaces, and backslashes', () => {
		for (const p of ['SERVER.JAR', 'server.jar.', 'server.jar ', 'Libraries\\a\\b.jar'])
			expect(isProtected(p), p).toBe(true);
	});
});

describe('host code', () => {
	it('knows the files Java, a loader or the system would run', () => {
		for (const rel of [
			'plugins/evil.jar',
			'mods/x.JAR',
			'mods/x.jar.',
			'mods\\x.jar ',
			'Main.class',
			'start.sh',
			'start.bat',
			'tools/run.ps1',
			'libnative.so',
			'user_jvm_args.txt',
			'USER_JVM_ARGS.TXT'
		])
			expect(isHostCode(rel), rel).toBe(true);
	});

	it('leaves config, worlds and disabled mods alone', () => {
		for (const rel of [
			'server.properties',
			'config/sodium.toml',
			'world/level.dat',
			'mods/x.jar.disabled',
			'jar',
			'',
			'mods/'
		])
			expect(isHostCode(rel), rel).toBe(false);
	});

	it('lets only the owner write code', () => {
		expect(() => assertMayWriteCode(user, 'plugins/evil.jar')).toThrow(
			/Only the owner may add or change evil\.jar/
		);
		expect(() => assertMayWriteCode(user, 'config/a.toml')).not.toThrow();
		expect(() => assertMayWriteCode(owner, 'plugins/evil.jar')).not.toThrow();
	});
});

let id: number;
let root: string;

beforeEach(() => {
	id = makeInstance().id;
	root = serverDir(id);
	mkdirSync(join(root, 'libraries'), { recursive: true });
	writeFileSync(join(root, 'server.jar'), 'JAR');
	writeFileSync(join(root, 'libraries/a.jar'), 'LIB');
	mkdirSync(join(root, 'mods'), { recursive: true });
	writeFileSync(join(root, 'mods/server.jar'), 'not the launcher');
});

describe('the file manager refuses to touch them', () => {
	it('delete', async () => {
		await expect(removeEntry(id, 'server.jar')).rejects.toThrow(/cannot be deleted/);
		await expect(removeEntry(id, 'libraries')).rejects.toThrow(/cannot be deleted/);
		await expect(removeEntry(id, 'libraries/a.jar')).rejects.toThrow(/cannot be deleted/);
		expect(existsSync(join(root, 'server.jar'))).toBe(true);
		await removeEntry(id, 'mods/server.jar'); // same name elsewhere is fine
		expect(existsSync(join(root, 'mods/server.jar'))).toBe(false);
	});

	it('rename, from and onto a protected name', async () => {
		await expect(moveEntry(owner, id, 'server.jar', 'old.jar')).rejects.toThrow(/cannot be moved/);
		await expect(moveEntry(owner, id, 'libraries', 'lib')).rejects.toThrow(/cannot be moved/);
		writeFileSync(join(root, 'other.jar'), 'x');
		await expect(moveEntry(owner, id, 'other.jar', 'SERVER.JAR')).rejects.toThrow(
			/cannot be replaced/
		);
		expect(readFileSync(join(root, 'server.jar'), 'utf8')).toBe('JAR');
	});

	it('creating a file or folder with a protected name', async () => {
		await expect(addFile(owner, id, '', 'eula.txt')).rejects.toThrow(/cannot be replaced/);
		expect(() => F.makeDirectory(id, '', 'Libraries')).toThrow(/cannot be replaced/);
	});

	it('uploads onto them, small and chunked, also nested in a dropped folder', async () => {
		const file = new File([new Uint8Array([1, 2, 3])], 'server.jar');
		await expect(F.saveUpload(id, '', file)).rejects.toThrow(/cannot be replaced/);
		await expect(F.saveUpload(id, '', new File(['x'], 'b.jar'), 'libraries/b.jar')).rejects.toThrow(
			/cannot be replaced/
		);
		await expect(F.beginUpload(owner, id, '', 'server.jar', 10)).rejects.toThrow(
			/cannot be replaced/
		);
		expect(readFileSync(join(root, 'server.jar'), 'utf8')).toBe('JAR');
		await F.saveUpload(id, 'mods', new File(['ok'], 'server.jar')); // elsewhere: allowed
	});

	it('editing stays possible for text files such as eula.txt', async () => {
		writeFileSync(join(root, 'eula.txt'), 'eula=false');
		await saveFile(owner, id, 'eula.txt', 'eula=true');
		expect(readFileSync(join(root, 'eula.txt'), 'utf8')).toBe('eula=true');
	});

	it('the listing marks them as locked', () => {
		const names = Object.fromEntries(
			F.listDirectory(id, '').entries.map((e) => [e.name, e.locked])
		);
		expect(names).toMatchObject({ 'server.jar': true, libraries: true, mods: false });
		expect(F.listDirectory(id, 'libraries').entries.every((e) => e.locked)).toBe(true);
	});
});

describe('while the server runs', () => {
	it('recognises the world folders by level-name, case-insensitively', () => {
		for (const p of ['world', 'World/region/r.0.0.mca', 'world_nether', 'world_the_end/DIM1'])
			expect(isWorldPath(p, 'world'), p).toBe(true);
		for (const p of ['worlds', 'mods/world', 'world.txt', 'world_backup', ''])
			expect(isWorldPath(p, 'world'), p).toBe(false);
		expect(isWorldPath('survival_nether/x', 'survival')).toBe(true);
		expect(isWorldPath('world', 'survival')).toBe(false);
	});

	it('refuses to change a world only while running', () => {
		expect(() => assertWorldIdle('world/level.dat', 'world', true, 'deleting from')).toThrow(
			/Stop the server before deleting from the world/
		);
		expect(() => assertWorldIdle('world/level.dat', 'world', false, 'deleting from')).not.toThrow();
		expect(() => assertWorldIdle('mods/a.jar', 'world', true, 'deleting from')).not.toThrow();
	});

	it('knows which files the server writes back', () => {
		for (const p of ['server.properties', 'OPS.json', 'whitelist.json', 'banned-ips.json'])
			expect(isRewrittenOnStop(p), p).toBe(true);
		expect(isRewrittenOnStop('config/server.properties')).toBe(false);
		expect(isRewrittenOnStop('usercache.json')).toBe(false);
	});

	it('marks them in a listing, using the level-name from server.properties', () => {
		writeFileSync(join(root, 'server.properties'), 'level-name=survival\n');
		writeFileSync(join(root, 'ops.json'), '[]');
		mkdirSync(join(root, 'survival'));
		mkdirSync(join(root, 'world'));
		const byName = Object.fromEntries(F.listDirectory(id, '').entries.map((e) => [e.name, e]));
		expect(byName.survival.inWorld).toBe(true);
		expect(byName.world.inWorld).toBe(false);
		expect(byName['ops.json'].rewritten).toBe(true);
		expect(byName['server.properties'].rewritten).toBe(true);
		expect(byName.mods.rewritten).toBe(false);
	});

	it('a stopped instance can be changed (no runner is attached)', async () => {
		mkdirSync(join(root, 'world'));
		expect(await isRunning(id)).toBe(false);
		await F.assertWorldStopped(id, 'world/level.dat', 'deleting from');
	});
});
