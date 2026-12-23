import { describe, expect, it } from 'vitest';

import { namedPathOf, nameHintFor, validatePackName } from './pack-naming';

const files = [{ path: 'overrides/config/a.toml' }, { path: 'overrides/readme.txt' }];
const folders = new Set(['overrides', 'server-overrides', 'client-overrides', 'overrides/config']);

describe('namedPathOf', () => {
	it('joins dir and name when creating, and trims trailing slashes when renaming', () => {
		expect(namedPathOf({ kind: 'file', dir: 'overrides/config', value: '  mod.toml  ' })).toBe(
			'overrides/config/mod.toml'
		);
		expect(
			namedPathOf({
				kind: 'folder',
				from: 'overrides/config',
				dir: 'overrides',
				value: ' overrides/cfg/// '
			})
		).toBe('overrides/cfg');
	});
});

describe('validatePackName', () => {
	it('requires a non-empty name and refuses slashes or dot segments when creating', () => {
		expect(
			validatePackName({ kind: 'file', dir: 'overrides', value: '   ' }, files, folders)
		).toMatch(/Enter a file name/);
		expect(
			validatePackName({ kind: 'folder', dir: 'overrides', value: '' }, files, folders)
		).toMatch(/Enter a folder name/);
		for (const bad of ['a/b.toml', 'a\\b.toml', '.', '..'])
			expect(
				validatePackName({ kind: 'file', dir: 'overrides', value: bad }, files, folders),
				bad
			).toMatch(/without slashes/);
	});

	it('requires paths inside a pack side and rejects leading slash or ..', () => {
		expect(
			validatePackName(
				{
					kind: 'file',
					from: 'overrides/config/a.toml',
					dir: 'overrides',
					value: '/overrides/a.toml'
				},
				files,
				folders
			)
		).toMatch(/leading slash/);
		expect(
			validatePackName(
				{
					kind: 'file',
					from: 'overrides/config/a.toml',
					dir: 'overrides',
					value: 'overrides/../a.toml'
				},
				files,
				folders
			)
		).toMatch(/leading slash/);
		expect(
			validatePackName(
				{ kind: 'file', from: 'overrides/config/a.toml', dir: 'overrides', value: 'other/a.toml' },
				files,
				folders
			)
		).toMatch(/Start the path with/);
	});

	it('allows keeping the same path on rename and refuses moving a folder into itself', () => {
		expect(
			validatePackName(
				{
					kind: 'folder',
					from: 'overrides/config',
					dir: 'overrides',
					value: 'overrides/config'
				},
				files,
				folders
			)
		).toBeUndefined();
		expect(
			validatePackName(
				{
					kind: 'folder',
					from: 'overrides/config',
					dir: 'overrides',
					value: 'overrides/config/sub'
				},
				files,
				folders
			)
		).toMatch(/into itself/);
	});

	it('rejects file/folder clashes and non-text extensions for new files', () => {
		expect(
			validatePackName({ kind: 'file', dir: 'overrides/config', value: 'a.toml' }, files, folders)
		).toMatch(/is a file/);
		expect(
			validatePackName({ kind: 'folder', dir: 'overrides', value: 'config' }, files, folders)
		).toMatch(/already exists/);
		expect(
			validatePackName({ kind: 'file', dir: 'overrides', value: 'config' }, files, folders)
		).toMatch(/is a folder/);
		expect(
			validatePackName({ kind: 'file', dir: 'overrides', value: 'mod.jar' }, files, folders)
		).toMatch(/Only text files/);
		expect(
			validatePackName({ kind: 'file', dir: 'overrides/config', value: 'new.toml' }, files, folders)
		).toBeUndefined();
	});
});

describe('nameHintFor', () => {
	it('describes create and rename inputs clearly', () => {
		expect(nameHintFor({ kind: 'file' })).toMatch(/text file/);
		expect(nameHintFor({ kind: 'folder' })).toMatch(/cannot contain slashes/);
		expect(nameHintFor({ kind: 'folder', from: 'overrides/config' })).toMatch(
			/overrides\/config\/sodium/
		);
	});
});
