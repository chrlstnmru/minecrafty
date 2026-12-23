import { CONFIG_SIDES, inSide } from '#lib/config-sides.js';
import { isEditable } from '#lib/editable.js';
import { joinPath, nameOf } from '#lib/paths.js';

// Pure naming and path validation rules for creating or renaming config files and folders in a pack.

export type Naming = {
	kind: 'file' | 'folder';
	/** Set when renaming an existing path; omitted when creating inside `dir`. */
	from?: string;
	dir: string;
	value: string;
};

/** The resulting pack path for a naming dialog input. */
export function namedPathOf(naming: Naming): string {
	return naming.from
		? naming.value.trim().replace(/\/+$/, '')
		: joinPath(naming.dir, naming.value.trim());
}

/** Validates a create/rename input against the pack's current files and folders. */
export function validatePackName(
	naming: Naming,
	existingFiles: readonly { path: string }[],
	folderPaths: ReadonlySet<string>
): string | undefined {
	const name = naming.value.trim();
	if (!name)
		return naming.from
			? `Enter a path, such as ${naming.kind === 'folder' ? 'overrides/config/sodium' : 'overrides/config/mod.toml'}`
			: naming.kind === 'folder'
				? 'Enter a folder name, such as sodium'
				: 'Enter a file name, such as mod.toml';
	if (!naming.from && (/[\\/]/.test(name) || name === '.' || name === '..'))
		return 'Use a name without slashes. Pick the folder first to choose where it goes.';
	const path = namedPathOf(naming);
	if (path.startsWith('/') || path.split('/').includes('..'))
		return 'Use a path in the pack, without a leading slash or ..';
	if (!inSide(path))
		return `Start the path with ${CONFIG_SIDES.join(', ')}, such as overrides/config/mod.toml`;
	if (path === naming.from) return undefined;
	if (naming.kind === 'folder' && naming.from && path.startsWith(`${naming.from}/`))
		return 'A folder cannot be moved into itself';
	const asFile = existingFiles.find((f) => f.path === path || path.startsWith(`${f.path}/`));
	if (asFile) return `${asFile.path} is a file`;
	if (naming.kind === 'folder') {
		if (folderPaths.has(path)) return `${path} already exists`;
	} else {
		if (folderPaths.has(path)) return `${path} is a folder`;
		if (!naming.from && !isEditable(nameOf(path)))
			return 'Only text files can be made here: .toml, .json, .yml, .properties, .cfg, .xml, .md and similar';
	}
	return undefined;
}

/** Helper text shown under the name input in the create/rename dialog. */
export function nameHintFor(naming: Pick<Naming, 'kind' | 'from'> | null): string {
	if (naming?.from)
		return `The path in the pack, starting with its folder, such as ${naming.kind === 'folder' ? 'overrides/config/sodium' : 'overrides/config/mod.toml'}.`;
	return naming?.kind === 'folder'
		? 'A folder name such as sodium. It cannot contain slashes.'
		: 'A text file such as mod.toml, options.json or config.yml.';
}
