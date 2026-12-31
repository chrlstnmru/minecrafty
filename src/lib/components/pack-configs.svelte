<script lang="ts">
	import { beforeNavigate, goto } from '$app/navigation';
	import { page } from '$app/state';
	import ArrowBackUpIcon from '@tabler/icons-svelte/icons/arrow-back-up';
	import ArrowsMoveIcon from '@tabler/icons-svelte/icons/arrows-move';
	import DownloadIcon from '@tabler/icons-svelte/icons/download';
	import FilePlusIcon from '@tabler/icons-svelte/icons/file-plus';
	import FileSearchIcon from '@tabler/icons-svelte/icons/file-search';
	import FolderPlusIcon from '@tabler/icons-svelte/icons/folder-plus';
	import FolderUpIcon from '@tabler/icons-svelte/icons/folder-up';
	import InfoCircleIcon from '@tabler/icons-svelte/icons/info-circle';
	import PencilIcon from '@tabler/icons-svelte/icons/pencil';
	import TrashIcon from '@tabler/icons-svelte/icons/trash';
	import UploadIcon from '@tabler/icons-svelte/icons/upload';
	import { onDestroy, untrack } from 'svelte';
	import { toast } from 'svelte-sonner';

	import FileTree from '#lib/components/file-tree.svelte';
	import DraftEditor from '#lib/components/files/draft-editor.svelte';
	import DraftSaveBar from '#lib/components/files/draft-save-bar.svelte';
	import MoveFolderDialog from '#lib/components/files/move-folder-dialog.svelte';
	import SelectionBar from '#lib/components/selection-bar.svelte';
	import { Button } from '#lib/components/ui/button/index.js';
	import * as Card from '#lib/components/ui/card/index.js';
	import * as Dialog from '#lib/components/ui/dialog/index.js';
	import * as Empty from '#lib/components/ui/empty/index.js';
	import * as Field from '#lib/components/ui/field/index.js';
	import { Input } from '#lib/components/ui/input/index.js';
	import * as Tooltip from '#lib/components/ui/tooltip/index.js';
	import {
		CONFIG_SIDES,
		DEFAULT_SIDE,
		isSide,
		serverCopyOf,
		SIDE_HINTS
	} from '#lib/config-sides.js';
	import { isEditable } from '#lib/editable.js';
	import { downloadZip } from '#lib/files/download-zip.js';
	import { decodeDrag, TREE_DRAG_TYPE } from '#lib/files/file-tree.js';
	import {
		batches,
		collectEntries,
		fromFileList,
		MAX_ITEMS,
		type FsEntry,
		type UploadItem
	} from '#lib/files/upload-entries.js';
	import { childFolders } from '#lib/folder-picker.js';
	import { formatBytes } from '#lib/format.js';
	import { getLocalPack, readPackConfig, savePackChanges } from '#lib/modpacks/builder.remote.js';
	import { PackConfigs } from '#lib/modpacks/pack-configs.svelte.js';
	import {
		namedPathOf,
		nameHintFor,
		validatePackName,
		type Naming
	} from '#lib/modpacks/pack-naming.js';
	import { joinPath, nameOf, under } from '#lib/paths.js';
	import { cn } from '#lib/utils.js';

	let {
		id,
		files,
		canWrite,
		class: className
	}: {
		id: number;
		files: { path: string; size: number }[];
		canWrite: boolean;
		class?: string;
	} = $props();

	const configs = new PackConfigs(`pack-${untrack(() => id)}`, () => files, {
		read: (path) => readPackConfig({ id, path }),
		save: (changes) => savePackChanges({ id, ...changes }),
		report: (text) => toast.error(text)
	});
	const drafts = configs.drafts;

	const listed = $derived(configs.listed);
	const changeCount = $derived(drafts.changeCount);
	const emptyFolders = $derived(configs.emptyFolders);
	const tree = $derived(configs.tree);
	const folderPaths = $derived(configs.folderPaths);
	const target = $derived(configs.target);
	const where = $derived(target);

	const open = $derived(drafts.open);

	onDestroy(() => configs.destroy());
	beforeNavigate((navigation) => drafts.leave(navigation, (url) => void goto(url)));

	// a new file or folder is named inside `dir` (the folder picked when it was asked for); a rename takes a whole path
	let naming = $state<Naming | null>(null);
	let namingOpen = $state(false);

	const namedPath = $derived(naming ? namedPathOf(naming) : '');
	const nameError = $derived(naming ? validatePackName(naming, listed, folderPaths) : undefined);

	// an empty field only keeps Create disabled; a mistake is shown once something is typed
	const shownError = $derived(naming?.value.trim() ? nameError : undefined);
	const nameHint = $derived(nameHintFor(naming));

	function startNaming(kind: 'file' | 'folder', from?: string) {
		naming = { kind, from, dir: target, value: from ?? '' };
		namingOpen = true;
	}

	function confirmName() {
		if (!naming || nameError) return;
		const { kind, from } = naming;
		const to = namedPath;
		namingOpen = false;
		if (from) {
			configs.movePaths([{ from, to }]);
			return;
		}
		if (kind === 'folder') {
			configs.createFolder(to);
			return;
		}
		configs.createFile(to);
	}

	const selection = $derived(configs.selection);
	const chosen = $derived(configs.chosen);
	const chosenLabel = $derived(configs.chosenLabel);
	const canDownload = $derived(configs.canDownload);

	let bulkMoveOpen = $state(false);
	let moveTo = $state('');

	function bulkDelete() {
		const label = chosenLabel;
		configs.deletePaths(chosen);
		configs.clearSelection();
		toast(`${label} will be deleted when you save`);
	}

	function bulkMove(folder: string) {
		const moves = chosen
			.map((path) => ({ from: path, to: joinPath(folder, nameOf(path)) }))
			.filter((move) => move.from !== move.to);
		if (configs.movePaths(moves)) configs.clearSelection();
	}

	let downloading = $state(false);

	async function download() {
		downloading = true;
		try {
			await downloadZip(`/modpacks/${id}/overrides/download`, chosen, 'config-files.zip');
		} catch (e) {
			toast.error(e instanceof Error && e.message ? e.message : 'Could not make the zip');
		} finally {
			downloading = false;
		}
	}

	let uploading = $state(false);
	let dragging = $state(false);
	let rootDrop = $state(false);
	let fileInput = $state<HTMLInputElement>();
	let folderInput = $state<HTMLInputElement>();

	async function upload(items: UploadItem[], dir: string) {
		if (!items.length) return;
		if (items.length > MAX_ITEMS) {
			toast.error(`That is too many files: add at most ${MAX_ITEMS} at a time`);
			return;
		}
		uploading = true;
		let added = 0;
		try {
			for (const batch of batches(items)) {
				const body = new FormData();
				for (const { file, path } of batch) {
					body.append('file', file);
					body.append('path', joinPath(dir, path));
				}
				const res = await fetch(`/modpacks/${id}/overrides`, { method: 'POST', body });
				if (!res.ok) throw new Error(((await res.json()) as { message?: string }).message);
				added += batch.length;
			}
			toast.success(added === 1 ? `Added ${items[0].file.name}` : `Added ${added} files`);
		} catch (e) {
			const reason = e instanceof Error && e.message ? e.message : 'Could not add the files';
			toast.error(added ? `${reason} (${added} of ${items.length} files were added)` : reason);
		} finally {
			await getLocalPack({ id }).refresh();
			uploading = false;
		}
	}

	async function drop(transfer: DataTransfer, dir: string) {
		// the entries must be taken now: the list is emptied once the event handler returns
		const entries = Array.from(transfer.items)
			.map((item) => item.webkitGetAsEntry?.())
			.filter((entry): entry is FileSystemEntry => !!entry);
		try {
			await upload(
				entries.length
					? await collectEntries(entries as unknown as FsEntry[])
					: fromFileList(transfer.files),
				dir
			);
		} catch {
			toast.error('Could not read what was dropped');
		}
	}

	const hasFiles = (event: DragEvent) => event.dataTransfer?.types.includes('Files') ?? false;
</script>

{#snippet tool(label: string, Icon: typeof FilePlusIcon, run: () => void, busy = false)}
	<Tooltip.Root>
		<Tooltip.Trigger>
			{#snippet child({ props })}
				<Button
					{...props}
					variant="ghost"
					size="icon"
					aria-label={label}
					loading={busy}
					onclick={run}
				>
					<Icon />
				</Button>
			{/snippet}
		</Tooltip.Trigger>
		<Tooltip.Content>{label}</Tooltip.Content>
	</Tooltip.Root>
{/snippet}

<Card.Root class={className}>
	<Card.Header>
		<Card.Title>Config files</Card.Title>
		<Card.Description>
			Kept in the .mrpack in their folder. A server made from this pack gets overrides, with
			server-overrides on top.
		</Card.Description>
	</Card.Header>
	<Card.Content
		class="grid min-h-0 flex-1 gap-4 max-md:overflow-y-auto md:grid-cols-[24rem_minmax(0,1fr)] md:grid-rows-[minmax(0,1fr)]"
	>
		<div
			role="group"
			aria-label="Config files"
			class="flex min-h-0 min-w-0 flex-col overflow-hidden rounded-lg border max-md:min-h-64 {dragging
				? 'bg-accent/30 ring-2 ring-ring/50'
				: ''}"
			ondragover={(event) => {
				if (!canWrite || !hasFiles(event)) return;
				event.preventDefault();
				dragging = true;
			}}
			ondragleave={(event) => {
				if (!event.currentTarget.contains(event.relatedTarget as Node)) dragging = false;
			}}
			ondrop={(event) => {
				dragging = false;
				if (!canWrite || !event.dataTransfer || !hasFiles(event)) return;
				event.preventDefault();
				void drop(event.dataTransfer, DEFAULT_SIDE);
			}}
		>
			<div class="flex items-center gap-1 border-b bg-muted/50 py-1.5 ps-3 pe-2">
				<span class="min-w-0 flex-1 truncate text-xs text-muted-foreground">Pack</span>
				{#if canWrite}
					<div class="flex shrink-0 items-center gap-0.5">
						{@render tool(`New file in ${where}`, FilePlusIcon, () => startNaming('file'))}
						{@render tool(`New folder in ${where}`, FolderPlusIcon, () => startNaming('folder'))}
						{@render tool(
							`Upload files to ${where}`,
							UploadIcon,
							() => fileInput?.click(),
							uploading
						)}
						{@render tool(
							`Upload a folder to ${where}`,
							FolderUpIcon,
							() => folderInput?.click(),
							uploading
						)}
					</div>
				{/if}
			</div>
			{#if canWrite}
				<input
					bind:this={fileInput}
					type="file"
					multiple
					class="hidden"
					onchange={(e) => {
						void upload(fromFileList(e.currentTarget.files ?? []), target);
						e.currentTarget.value = '';
					}}
				/>
				<input
					bind:this={folderInput}
					type="file"
					webkitdirectory
					multiple
					class="hidden"
					onchange={(e) => {
						void upload(fromFileList(e.currentTarget.files ?? []), target);
						e.currentTarget.value = '';
					}}
				/>
			{/if}
			<!-- clicking anywhere in the tree but on a row goes back to overrides -->
			<div
				role="presentation"
				class="min-h-0 flex-1 overflow-y-auto p-2 {rootDrop ? 'bg-accent/30' : ''}"
				onclick={(event) => {
					if (!(event.target as Element).closest('[data-tree-row]')) configs.selectFolder('');
				}}
				ondragover={(event) => {
					if (!canWrite || !event.dataTransfer?.types.includes(TREE_DRAG_TYPE)) return;
					event.preventDefault();
					rootDrop = true;
				}}
				ondragleave={(event) => {
					if (!event.currentTarget.contains(event.relatedTarget as Node)) rootDrop = false;
				}}
				ondragend={() => (rootDrop = false)}
				ondrop={(event) => {
					rootDrop = false;
					const from = decodeDrag(event.dataTransfer?.getData(TREE_DRAG_TYPE));
					if (!canWrite || !from.length) return;
					event.preventDefault();
					configs.moveInto(from, DEFAULT_SIDE);
				}}
			>
				{#if tree.length}
					<FileTree
						nodes={tree}
						selected={open}
						selectedFolder={target}
						selectable={(file) => !file.deleted && isEditable(file.path)}
						unselectableTitle={(file) =>
							file.deleted ? 'Deleted when you save' : 'Not a text file'
						}
						nameClass={(file) => (file.deleted ? 'line-through' : undefined)}
						dragDisabled={(file) => !!file.deleted}
						status={(file) =>
							file.pending
								? { tone: 'info', label: 'New file, not saved yet' }
								: file.path === drafts.failedPath
									? { tone: 'danger', label: 'Stopped the save' }
									: file.deleted
										? { tone: 'danger', label: 'Deleted when you save' }
										: drafts.dirty(file.path)
											? { tone: 'warning', label: 'Unsaved changes' }
											: file.moved
												? { tone: 'info', label: `Moved from ${file.original} when you save` }
												: undefined
						}
						folderStatus={(folder) =>
							emptyFolders.includes(folder.path) && !listed.some((f) => under(f.path, folder.path))
								? { tone: 'info', label: 'Empty folder, not kept in the pack' }
								: undefined
						}
						onselect={(file) => configs.selectFile(file.path)}
						{selection}
						onselection={(next) => configs.setSelection(next)}
						checkable={(path) => !isSide(path) && configs.choosable(path)}
						folderDraggable={(path) => !isSide(path)}
						folderTitle={(folder) => (isSide(folder.path) ? SIDE_HINTS[folder.path] : undefined)}
						onselectfolder={(path) => configs.selectFolder(path)}
						ondropfiles={canWrite ? (folder, transfer) => void drop(transfer, folder) : undefined}
						onmove={canWrite ? (from, folder) => configs.moveInto(from, folder) : undefined}
					>
						{#snippet folderTrailing(folder)}
							{#if canWrite && !isSide(folder.path)}
								<Button
									variant="ghost"
									size="icon"
									aria-label="Rename {folder.path}"
									onclick={() => startNaming('folder', folder.path)}
								>
									<PencilIcon />
								</Button>
								<Button
									variant="destructive-ghost"
									size="icon"
									aria-label="Delete the folder {folder.path}"
									onclick={() => configs.deletePaths([folder.path])}
								>
									<TrashIcon />
								</Button>
							{/if}
						{/snippet}
						{#snippet trailing(file)}
							{#if file.deleted}
								<span class="ms-auto shrink-0 text-xs text-muted-foreground">
									{formatBytes(file.size)}
								</span>
								{#if canWrite}
									<Button
										variant="ghost"
										size="icon"
										aria-label="Keep {file.path}"
										onclick={() => configs.undoChange(file.original)}
									>
										<ArrowBackUpIcon />
									</Button>
								{/if}
							{:else}
								{#if file.pending}
									<Button
										variant="destructive-ghost"
										size="icon"
										class="ms-auto"
										aria-label="Discard the new file {file.path}"
										onclick={() => drafts.askDiscard([file.path])}
									>
										<TrashIcon />
									</Button>
								{:else}
									{const copy = $derived(serverCopyOf(file.path))}
									{#if copy && listed.some((f) => !f.deleted && f.path === copy)}
										<Tooltip.Root>
											<Tooltip.Trigger
												class="shrink-0 text-muted-foreground"
												aria-label="Servers use the copy in server-overrides"
											>
												<InfoCircleIcon class="size-3.5" />
											</Tooltip.Trigger>
											<Tooltip.Content>Servers use the copy in server-overrides.</Tooltip.Content>
										</Tooltip.Root>
									{/if}
									<span class="shrink-0 text-xs text-muted-foreground">
										{formatBytes(file.size)}
									</span>
								{/if}
								{#if canWrite && !file.pending}
									{#if file.moved}
										<Button
											variant="ghost"
											size="icon"
											aria-label="Undo moving {file.original}"
											onclick={() => configs.undoChange(file.original)}
										>
											<ArrowBackUpIcon />
										</Button>
									{/if}
									<Button
										variant="ghost"
										size="icon"
										aria-label="Rename {file.path}"
										onclick={() => startNaming('file', file.path)}
									>
										<PencilIcon />
									</Button>
									<Button
										variant="destructive-ghost"
										size="icon"
										aria-label="Delete {file.path}"
										onclick={() => configs.deletePaths([file.path])}
									>
										<TrashIcon />
									</Button>
								{/if}
							{/if}
						{/snippet}
					</FileTree>
				{/if}
			</div>
			{#if canWrite}
				<p class="border-t px-3 py-1.5 text-xs text-muted-foreground">
					Files are saved in overrides unless you pick a folder.
				</p>
			{/if}
		</div>

		<div
			class={cn(
				'grid h-full min-h-0 min-w-0 content-start gap-3',
				open !== null ? 'grid-rows-[auto_minmax(0,1fr)]' : 'grid-rows-1'
			)}
		>
			{#if open === null}
				<Empty.Root class="border border-dotted p-8">
					<Empty.Header>
						<Empty.Title>Choose a file</Empty.Title>
						<Empty.Description>
							Pick a text file on the left to read it{canWrite ? ', or make a new one' : ''}.
						</Empty.Description>
					</Empty.Header>
				</Empty.Root>
			{:else}
				<DraftEditor
					{drafts}
					readonly={!canWrite}
					toolbar="top"
					showPath
					plural="changes"
					editorClass="max-md:h-96"
				/>
			{/if}
		</div>
	</Card.Content>
</Card.Root>

<Dialog.Root bind:open={namingOpen}>
	<Dialog.Content>
		<Dialog.Header>
			<Dialog.Title>
				{naming?.from
					? 'Rename or move'
					: naming?.kind === 'folder'
						? 'New folder'
						: 'New config file'}
			</Dialog.Title>
			<Dialog.Description>
				{#if naming?.from}
					The path in the pack, starting with its folder. A new folder in the path is made for you.
				{:else}
					Made in <span class="font-mono">{naming?.dir || DEFAULT_SIDE}</span>{naming?.kind ===
					'folder'
						? ', and kept once it holds a file.'
						: '.'}
				{/if}
			</Dialog.Description>
		</Dialog.Header>
		{#if naming}
			<form
				class="grid gap-4"
				onsubmit={(e) => {
					e.preventDefault();
					void confirmName();
				}}
			>
				<Field.Field data-invalid={shownError ? true : undefined}>
					<Field.Label for="config-path">{naming.from ? 'Path' : 'Name'}</Field.Label>
					<Input
						id="config-path"
						bind:value={naming.value}
						placeholder={naming.from ? undefined : naming.kind === 'folder' ? 'sodium' : 'mod.toml'}
						class="font-mono"
						autocomplete="off"
						aria-invalid={shownError ? true : undefined}
						aria-describedby="config-path-help"
					/>
					{#if shownError}
						<Field.Error id="config-path-help">{shownError}</Field.Error>
					{:else}
						<Field.Description id="config-path-help">{nameHint}</Field.Description>
					{/if}
				</Field.Field>
				<Dialog.Footer>
					<Button type="button" variant="ghost" onclick={() => (namingOpen = false)}>Cancel</Button>
					<Button type="submit" disabled={!!nameError}>
						{naming.from ? 'Move' : 'Create'}
					</Button>
				</Dialog.Footer>
			</form>
		{/if}
	</Dialog.Content>
</Dialog.Root>

<DraftSaveBar
	{drafts}
	readonly={!canWrite}
	plural="changes"
	allDetail="edits, new files, moves or deletes. All of them are dropped."
/>

<MoveFolderDialog
	bind:open={bulkMoveOpen}
	bind:folder={moveTo}
	{chosen}
	label={chosenLabel}
	list={(folder) => childFolders(folderPaths, folder)}
	rootLabel="pack"
	requireSubfolder
	onmove={bulkMove}
/>

{#if chosen.length}
	<SelectionBar
		label={chosenLabel}
		raised={canWrite && changeCount > 0}
		onclear={() => configs.clearSelection()}
	>
		{#if canWrite}
			<Button variant="destructive-ghost" size="sm" onclick={bulkDelete}>
				<TrashIcon />Delete
			</Button>
			<Button
				variant="ghost"
				size="sm"
				onclick={() => {
					moveTo = target;
					bulkMoveOpen = true;
				}}
			>
				<ArrowsMoveIcon />Move
			</Button>
		{/if}
		<Button
			variant="ghost"
			size="sm"
			loading={downloading}
			disabled={!canDownload}
			title={canDownload ? undefined : 'Save first: new and moved files are not in the pack yet'}
			onclick={download}
		>
			<DownloadIcon />Download
		</Button>
	</SelectionBar>
{/if}
