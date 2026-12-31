<script lang="ts">
	import WandIcon from '@tabler/icons-svelte/icons/wand';

	import type { FileDrafts } from '#lib/files/file-drafts.svelte.js';

	import CodeEditor from '#lib/components/config-editor/code-editor.svelte';
	import { Button } from '#lib/components/ui/button/index.js';
	import { Separator } from '#lib/components/ui/separator/index.js';
	import { Skeleton } from '#lib/components/ui/skeleton/index.js';
	import { formatKind } from '#lib/config-format.js';
	import { saveDrafts } from '#lib/files/save-feedback.js';

	let {
		drafts,
		readonly = false,
		toolbar = 'bottom',
		showPath = false,
		showSkeleton = false,
		plural = 'files',
		editorClass
	}: {
		drafts: FileDrafts;
		readonly?: boolean;
		toolbar?: 'top' | 'bottom';
		showPath?: boolean;
		showSkeleton?: boolean;
		plural?: string;
		editorClass?: string;
	} = $props();

	const open = $derived(drafts.open);
	const entry = $derived(drafts.current);
	const file = $derived(drafts.file);
	const dirty = $derived(entry ? entry.content !== entry.loaded : false);
	const unsaved = $derived(open ? drafts.dirty(open) : false);
	const canFormat = $derived(!!entry && (entry.isNew || !!file?.current));

	const errorMessage = (e: unknown, fallback: string) =>
		(e as { body?: { message?: string } }).body?.message ?? fallback;

	function save() {
		if (readonly || !open) return;
		void saveDrafts(drafts, { only: [open], plural });
	}

	function discard() {
		if (!open || !entry) return;
		if (entry.isNew) drafts.askDiscard([open]);
		else drafts.revert(open);
	}
</script>

{#snippet controls()}
	<div
		class={
			toolbar === 'top'
				? 'flex flex-wrap items-center gap-2'
				: 'flex items-center justify-end gap-2'
		}
	>
		{#if showPath && open}
			<span class="min-w-0 flex-1 truncate font-mono text-sm">{open}</span>
		{/if}
		{#if entry?.isNew}
			<span
				class={showPath ? 'text-xs text-muted-foreground' : 'me-auto text-xs text-muted-foreground'}
			>
				New file, not saved yet
			</span>
		{:else if dirty}
			<span
				class={showPath ? 'text-xs text-muted-foreground' : 'me-auto text-xs text-muted-foreground'}
			>
				Unsaved changes
			</span>
		{/if}
		{#if !readonly}
			{#if open && formatKind(open)}
				<Button variant="outline" onclick={() => drafts.format()} disabled={!canFormat}>
					<WandIcon />Format
				</Button>
				{#if toolbar === 'top'}
					<Separator orientation="vertical" />
				{/if}
			{/if}
			<Button variant="destructive-ghost" onclick={discard} disabled={!unsaved}>Discard</Button>
			<Button onclick={save} loading={drafts.saving} disabled={!unsaved}>Save</Button>
		{/if}
	</div>
{/snippet}

{#snippet body()}
	{#if file?.error}
		<p class="text-sm text-destructive" role="alert">
			{errorMessage(file.error, 'Could not open this file.')}
		</p>
	{:else if open && entry && (entry.isNew || file?.current)}
		{#key entry.key}
			<CodeEditor
				bind:value={entry.content}
				filename={open}
				modelKey={drafts.modelKey(open)}
				{readonly}
				onsave={save}
				onformat={readonly ? undefined : () => drafts.format()}
				class={editorClass}
			/>
		{/key}
	{:else if showSkeleton}
		<Skeleton class="min-h-0 flex-1" />
	{/if}
{/snippet}

{#if toolbar === 'top'}
	{@render controls()}
	{@render body()}
{:else}
	{@render body()}
	{@render controls()}
{/if}
