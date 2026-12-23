import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	statSync,
	symlinkSync,
	writeFileSync
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { crc32, deflateRawSync } from 'node:zlib';
import { beforeEach, describe, expect, it } from 'vitest';

import { safeEntryName } from '#lib/safe-entry-name.js';

import { extractZip, listZipEntries, Zip, zipStream, type ZipSource } from './zip';

const hasUnzip = spawnSync('unzip', ['-v']).status === 0;

/** A one-entry zip assembled by hand, so the reader can be fed odd or hostile values. */
function zipOf(opts: {
	name?: string;
	content?: Uint8Array;
	method?: 0 | 8;
	declaredSize?: number;
	crc?: number;
	flags?: number;
	eocdCount?: number;
}) {
	const name = new TextEncoder().encode(opts.name ?? 'a.txt');
	const raw = opts.content ?? new TextEncoder().encode('hello');
	const packed = opts.method === 0 ? raw : deflateRawSync(raw);
	const size = opts.declaredSize ?? raw.length;
	const crc = opts.crc ?? crc32(raw);
	const flags = opts.flags ?? 0;

	const local = new Uint8Array(30 + name.length);
	const lv = new DataView(local.buffer);
	lv.setUint32(0, 0x04034b50, true);
	lv.setUint16(8, opts.method ?? 8, true);
	lv.setUint16(26, name.length, true);
	local.set(name, 30);

	const central = new Uint8Array(46 + name.length);
	const cv = new DataView(central.buffer);
	cv.setUint32(0, 0x02014b50, true);
	cv.setUint16(8, flags, true);
	cv.setUint16(10, opts.method ?? 8, true);
	cv.setUint32(16, crc, true);
	cv.setUint32(20, packed.length, true);
	cv.setUint32(24, size, true);
	cv.setUint16(28, name.length, true);
	cv.setUint32(42, 0, true);
	central.set(name, 46);

	const end = new Uint8Array(22);
	const ev = new DataView(end.buffer);
	ev.setUint32(0, 0x06054b50, true);
	ev.setUint16(8, opts.eocdCount ?? 1, true);
	ev.setUint16(10, opts.eocdCount ?? 1, true);
	ev.setUint32(12, central.length, true);
	ev.setUint32(16, local.length + packed.length, true);

	return new Uint8Array([...local, ...packed, ...central, ...end]);
}

async function build(entries: ZipSource[]) {
	return new Uint8Array(await new Response(zipStream(entries)).arrayBuffer());
}

describe('Zip reader', () => {
	it('reads deflated and stored entries', () => {
		const deflated = new Zip(
			zipOf({ content: new TextEncoder().encode('deflated text'), method: 8 })
		);
		expect(new TextDecoder().decode(deflated.read(deflated.entries[0]))).toBe('deflated text');

		const stored = new Zip(zipOf({ content: new TextEncoder().encode('stored text'), method: 0 }));
		expect(new TextDecoder().decode(stored.read(stored.entries[0]))).toBe('stored text');
	});

	it('finds entries by name and flags folders', () => {
		const zip = new Zip(zipOf({ name: 'dir/', content: new Uint8Array(0), method: 0 }));
		expect(zip.find('dir/')?.isDir).toBe(true);
		expect(zip.find('missing')).toBeUndefined();
	});

	it('returns an empty file without asking the inflater for a zero-size limit', () => {
		const zip = new Zip(zipOf({ content: new Uint8Array(0), method: 8 }));
		expect(zip.read(zip.entries[0]).length).toBe(0);
	});

	it('rejects data that is not a zip', () => {
		expect(() => new Zip(new TextEncoder().encode('this is not a zip file at all'))).toThrow(
			/valid zip/i
		);
		expect(() => new Zip(new Uint8Array(0))).toThrow();
	});

	it('rejects Zip64 archives', () => {
		expect(() => new Zip(zipOf({ eocdCount: 0xffff }))).toThrow(/Zip64/);
	});

	it('accepts non-Zip64 archives with more than 50,000 entries and refuses writing 65,535', async () => {
		// central directory is shorter than 50_001 entries so it fails as damaged, NOT "too many entries"
		expect(() => new Zip(zipOf({ eocdCount: 50_001 }))).toThrow(/damaged/);
		const tooMany: ZipSource[] = Array.from({ length: 65_535 }, (_, i) => ({
			kind: 'dir',
			name: `d${i}`,
			modified: new Date(0)
		}));
		await expect(build(tooMany)).rejects.toThrow(/Too many files/);
	});

	it('rejects a damaged central directory', () => {
		const good = zipOf({});
		const damaged = good.slice();
		const at = damaged.findIndex(
			(_, i) => new DataView(damaged.buffer).getUint32(i, true) === 0x02014b50
		);
		damaged[at] = 0;
		expect(() => new Zip(damaged)).toThrow(/damaged/);
	});

	it('refuses encrypted entries', () => {
		const zip = new Zip(zipOf({ flags: 1 }));
		expect(() => zip.read(zip.entries[0])).toThrow(/encrypted/);
	});

	it('does not inflate past the declared size (zip bomb guard)', () => {
		const bomb = new Uint8Array(5_000_000);
		const zip = new Zip(zipOf({ content: bomb, declaredSize: 100 }));
		expect(() => zip.read(zip.entries[0])).toThrow();
	});

	it('rejects an entry whose real size or CRC differs from the declared one', () => {
		const badSize = new Zip(
			zipOf({ content: new TextEncoder().encode('twelve bytes'), declaredSize: 20 })
		);
		expect(() => badSize.read(badSize.entries[0])).toThrow(/corrupt/);

		const badCrc = new Zip(zipOf({ content: new TextEncoder().encode('hello'), crc: 0xdeadbeef }));
		expect(() => badCrc.read(badCrc.entries[0])).toThrow(/corrupt/);
	});

	it('refuses unsupported compression methods', () => {
		const data = zipOf({ method: 8 });
		const zip = new Zip(data);
		zip.entries[0].method = 12; // bzip2
		expect(() => zip.read(zip.entries[0])).toThrow(/unsupported compression/);
	});
});

describe('extractZip', () => {
	let work: string;
	let dest: string;
	const zipPath = () => join(work, 'a.zip');

	async function zipTo(entries: ZipSource[]) {
		await Bun.write(zipPath(), new Response(zipStream(entries)));
	}

	function named(name: string): ZipSource {
		const path = join(work, 'payload.txt');
		writeFileSync(path, 'payload');
		return { kind: 'file', name, path, modified: new Date() };
	}

	beforeEach(() => {
		work = mkdtempSync(join(tmpdir(), 'zip-extract-'));
		dest = join(work, 'out');
	});

	it('restores folders, empty files, unicode names and large random data exactly', async () => {
		const src = join(work, 'src');
		mkdirSync(join(src, 'sub', 'deeper'), { recursive: true });
		mkdirSync(join(src, 'empty'));
		writeFileSync(join(src, 'a.txt'), 'hello\n');
		writeFileSync(join(src, 'zero.txt'), '');
		writeFileSync(join(src, 'sub', 'ünï cödé.txt'), 'unicode');
		writeFileSync(join(src, 'sub', 'deeper', 'text.txt'), 'compressible\n'.repeat(80_000));
		const random = randomBytes(3_000_000);
		writeFileSync(join(src, 'sub', 'random.bin'), random);

		await zipTo(listZipEntries(src));
		expect(await extractZip(zipPath(), dest)).toBe(5);

		expect(readFileSync(join(dest, 'a.txt'), 'utf8')).toBe('hello\n');
		expect(statSync(join(dest, 'zero.txt')).size).toBe(0);
		expect(readFileSync(join(dest, 'sub', 'ünï cödé.txt'), 'utf8')).toBe('unicode');
		expect(statSync(join(dest, 'empty')).isDirectory()).toBe(true);
		expect(readFileSync(join(dest, 'sub', 'random.bin')).equals(random)).toBe(true);
		expect(readFileSync(join(dest, 'sub', 'deeper', 'text.txt'), 'utf8')).toBe(
			'compressible\n'.repeat(80_000)
		);
	});

	it.each([
		'../evil.txt',
		'a/../../evil.txt',
		'/abs/evil.txt',
		'C:/evil.txt',
		'a\\..\\evil.txt',
		'..'
	])('refuses the name %j before writing anything', async (name) => {
		await zipTo([named('fine.txt'), named(name)]);
		await expect(extractZip(zipPath(), dest)).rejects.toThrow(/Unsafe path/);
		expect(readdirSync(dest)).toEqual([]);
		expect(existsSync(join(work, 'evil.txt'))).toBe(false);
	});

	it('refuses a damaged file instead of restoring wrong data', async () => {
		const src = join(work, 'src');
		mkdirSync(src);
		writeFileSync(join(src, 'data.bin'), randomBytes(200_000));
		await zipTo(listZipEntries(src));
		const bytes = readFileSync(zipPath());
		bytes[5000] ^= 0xff;
		writeFileSync(zipPath(), bytes);
		await expect(extractZip(zipPath(), dest)).rejects.toThrow();
	});

	it('refuses a truncated archive and a file that is not a zip', async () => {
		const src = join(work, 'src');
		mkdirSync(src);
		writeFileSync(join(src, 'data.bin'), randomBytes(50_000));
		await zipTo(listZipEntries(src));
		writeFileSync(zipPath(), readFileSync(zipPath()).subarray(0, 100));
		await expect(extractZip(zipPath(), dest)).rejects.toThrow();

		writeFileSync(zipPath(), 'definitely not a zip, just some text '.repeat(10));
		await expect(extractZip(zipPath(), dest)).rejects.toThrow(/Not a valid zip/);
	});
});

describe('listZipEntries', () => {
	it('skips symlinks and anything rejected by the skip filter', () => {
		const root = mkdtempSync(join(tmpdir(), 'zip-list-'));
		const outside = mkdtempSync(join(tmpdir(), 'zip-outside-'));
		writeFileSync(join(outside, 'secret.txt'), 'nope');
		mkdirSync(join(root, 'keep'));
		mkdirSync(join(root, 'ignored'));
		writeFileSync(join(root, 'keep', 'a.txt'), 'ok');
		writeFileSync(join(root, 'ignored', 'b.txt'), 'skip');
		symlinkSync(join(outside, 'secret.txt'), join(root, 'link.txt'));
		symlinkSync(outside, join(root, 'link-dir'));

		const names = listZipEntries(root, (rel) => rel === 'ignored').map((e) => e.name);
		expect(names.sort()).toEqual(['keep', 'keep/a.txt']);
	});
});

describe('zip writer', () => {
	function tree() {
		const dir = mkdtempSync(join(tmpdir(), 'zip-writer-'));
		mkdirSync(join(dir, 'sub'));
		mkdirSync(join(dir, 'empty'));
		writeFileSync(join(dir, 'a.txt'), 'hello zip\n');
		writeFileSync(join(dir, 'zero.txt'), '');
		writeFileSync(join(dir, 'sub', 'ünï cödé.txt'), 'unicode name');
		writeFileSync(join(dir, 'sub', 'text.txt'), 'compressible line\n'.repeat(50_000));
		writeFileSync(join(dir, 'sub', 'random.bin'), randomBytes(3_000_000));
		const modified = new Date('2024-05-06T07:08:10');
		const entries: ZipSource[] = [
			{ kind: 'file', name: 'a.txt', path: join(dir, 'a.txt'), modified },
			{ kind: 'file', name: 'zero.txt', path: join(dir, 'zero.txt'), modified },
			{ kind: 'dir', name: 'empty', modified },
			{ kind: 'dir', name: 'sub', modified },
			{ kind: 'file', name: 'sub/ünï cödé.txt', path: join(dir, 'sub', 'ünï cödé.txt'), modified },
			{ kind: 'file', name: 'sub/text.txt', path: join(dir, 'sub', 'text.txt'), modified },
			{ kind: 'file', name: 'sub/random.bin', path: join(dir, 'sub', 'random.bin'), modified }
		];
		return { dir, entries };
	}

	it('produces an archive our reader reads back byte for byte', async () => {
		const { dir, entries } = tree();
		const zip = new Zip(await build(entries));

		expect(zip.entries.map((e) => e.name)).toEqual(
			entries.map((e) => (e.kind === 'dir' ? e.name + '/' : e.name))
		);
		for (const entry of zip.entries.filter((e) => !e.isDir)) {
			expect(Buffer.from(zip.read(entry)).equals(readFileSync(join(dir, entry.name)))).toBe(true);
		}
	});

	it('keeps empty files, empty folders and non-ASCII names', async () => {
		const { entries } = tree();
		const zip = new Zip(await build(entries));
		expect(zip.find('empty/')?.isDir).toBe(true);
		expect(zip.read(zip.find('zero.txt')!).length).toBe(0);
		expect(zip.find('sub/ünï cödé.txt')).toBeDefined();
	});

	it('compresses text but does not blow up incompressible data', async () => {
		const { entries } = tree();
		const zip = new Zip(await build(entries));
		const text = zip.find('sub/text.txt')!;
		const random = zip.find('sub/random.bin')!;
		expect(text.compressedSize).toBeLessThan(text.size / 20);
		expect(random.compressedSize).toBeLessThan(random.size * 1.01);
	});

	it.skipIf(!hasUnzip)('is accepted by the real unzip tool', async () => {
		const { dir, entries } = tree();
		const out = join(dir, 'out.zip');
		writeFileSync(out, await build(entries));
		const result = spawnSync('unzip', ['-t', out], { encoding: 'utf8' });
		expect(result.status).toBe(0);
		expect(result.stdout).toContain('No errors detected');
	});

	it('writes an empty archive that is still valid', async () => {
		const zip = new Zip(await build([]));
		expect(zip.entries).toEqual([]);
	});

	it('fails the stream when a file cannot be read', async () => {
		const { dir } = tree();
		const entries: ZipSource[] = [
			{ kind: 'file', name: 'gone.txt', path: join(dir, 'does-not-exist'), modified: new Date() }
		];
		await expect(build(entries)).rejects.toThrow();
	});

	it('refuses archives with more entries than a zip can count', async () => {
		const many: ZipSource[] = Array.from({ length: 0x10000 }, (_, i) => ({
			kind: 'dir',
			name: `d${i}`,
			modified: new Date()
		}));
		await expect(build(many)).rejects.toThrow(/Too many files/);
	});

	it('can include a symlink target as a plain file when asked to', async () => {
		const { dir } = tree();
		symlinkSync(join(dir, 'a.txt'), join(dir, 'link.txt'));
		const zip = new Zip(
			await build([
				{ kind: 'file', name: 'link.txt', path: join(dir, 'link.txt'), modified: new Date() }
			])
		);
		expect(Buffer.from(zip.read(zip.find('link.txt')!)).toString()).toBe('hello zip\n');
	});
});

describe('safeEntryName', () => {
	it('keeps plain relative paths and drops "./" and doubled slashes', () => {
		expect(safeEntryName('a/b.txt')).toBe('a/b.txt');
		expect(safeEntryName('./a//b.txt')).toBe('a/b.txt');
		expect(safeEntryName('dir/')).toBe('dir');
	});

	it('rejects everything that could leave the folder', () => {
		for (const bad of ['', '/x', '../x', 'a/../b', 'a\\b', 'C:x', 'a\0b', '.', './'])
			expect(safeEntryName(bad), JSON.stringify(bad)).toBeNull();
	});
});
