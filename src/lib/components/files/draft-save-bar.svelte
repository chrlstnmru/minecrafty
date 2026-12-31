<script lang="ts">
	import type { FileDrafts } from '#lib/files/file-drafts.svelte.js';

	import DiscardDialog from '#lib/components/discard-dialog.svelte';
	import SaveBar from '#lib/components/save-bar.svelte';
	import { saveDrafts } from '#lib/files/save-feedback.js';

	let {
		drafts,
		readonly = false,
		plural = 'files',
		allDetail
	}: {
		drafts: FileDrafts;
		readonly?: boolean;
		plural?: string;
		allDetail?: string;
	} = $props();
</script>

<DiscardDialog {drafts} {allDetail} />

{#if !readonly && drafts.changeCount}
	<SaveBar
		changeCount={drafts.changeCount}
		noun={['file', 'files']}
		error={drafts.saveError}
		saving={drafts.saving}
		canSave={!drafts.saving}
		saveLabel="Save all"
		discardLabel="Discard all"
		onsave={() => saveDrafts(drafts, { plural })}
		ondiscard={() => drafts.askDiscardAll()}
	/>
{/if}
