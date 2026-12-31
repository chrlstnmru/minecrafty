<script lang="ts">
	import FolderPicker from '#lib/components/folder-picker.svelte';
	import { Button } from '#lib/components/ui/button/index.js';
	import * as Dialog from '#lib/components/ui/dialog/index.js';
	import { canMoveInto } from '#lib/files/file-tree.js';
	import { insideAny } from '#lib/folder-picker.js';

	let {
		open = $bindable(false),
		folder = $bindable(''),
		chosen,
		label,
		list,
		rootLabel,
		requireSubfolder = false,
		rootDestination = `the ${rootLabel} folder`,
		onmove
	}: {
		open: boolean;
		folder: string;
		chosen: string[];
		label: string;
		list: (folder: string) => string[] | Promise<string[]>;
		rootLabel: string;
		requireSubfolder?: boolean;
		rootDestination?: string;
		onmove: (folder: string) => void | Promise<void>;
	} = $props();

	const disabled = $derived((requireSubfolder && !folder) || !canMoveInto(chosen, folder));
	const submitLabel = $derived(
		folder
			? `Move to ${folder}`
			: requireSubfolder
				? 'Open a folder to move into'
				: `Move to ${rootDestination}`
	);

	function confirm() {
		open = false;
		void onmove(folder);
	}
</script>

<Dialog.Root bind:open>
	<Dialog.Content>
		<Dialog.Header>
			<Dialog.Title>Move {label}</Dialog.Title>
			<Dialog.Description>
				Open the folder to move into. Each item keeps its name, and nothing moves if a name is
				already there.
			</Dialog.Description>
		</Dialog.Header>
		<FolderPicker
			bind:folder
			{list}
			exclude={(candidate) => insideAny(candidate, chosen)}
			{rootLabel}
		/>
		<Dialog.Footer>
			<Button type="button" variant="ghost" onclick={() => (open = false)}>Cancel</Button>
			<Button class="min-w-0" {disabled} onclick={confirm}>
				<span class="truncate">{submitLabel}</span>
			</Button>
		</Dialog.Footer>
	</Dialog.Content>
</Dialog.Root>
