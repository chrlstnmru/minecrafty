<script lang="ts">
	import { goto } from '$app/navigation';
	import { page } from '$app/state';
	import UploadIcon from '@tabler/icons-svelte/icons/upload';
	import { toast } from 'svelte-sonner';

	import Combobox from '#lib/components/combobox.svelte';
	import InstanceIcon from '#lib/components/instance-icon.svelte';
	import * as AlertDialog from '#lib/components/ui/alert-dialog/index.js';
	import { Button } from '#lib/components/ui/button/index.js';
	import * as Card from '#lib/components/ui/card/index.js';
	import * as Field from '#lib/components/ui/field/index.js';
	import { Input } from '#lib/components/ui/input/index.js';
	import {
		applyPackVersionChange,
		deleteLocalPack,
		getLocalPack,
		packLoaderBuilds,
		packMinecraftVersions,
		previewPackVersionChange,
		removePackIcon,
		setPackLoaderVersion,
		updateLocalPack
	} from '#lib/modpacks/builder.remote.js';

	// the route only matches when `[id=integer]` parses, so this is always a number
	const id = $derived(Number(page.params.id));
	const loadedPack = $derived(getLocalPack({ id }));
	const pack = $derived(await loadedPack);
	let deleting = $state(false);

	const message = (e: unknown, fallback: string) =>
		(e as { body?: { message?: string } }).body?.message ?? fallback;

	let iconInput = $state<HTMLInputElement>();
	let iconBusy = $state(false);

	async function uploadIcon(file: File | undefined) {
		if (!file) return;
		iconBusy = true;
		try {
			const body = new FormData();
			body.set('file', file);
			const res = await fetch(`/modpacks/${id}/icon`, { method: 'POST', body });
			if (!res.ok) throw new Error(((await res.json()) as { message?: string }).message);
			await loadedPack.refresh();
			toast.success('Icon changed');
		} catch (e) {
			toast.error(e instanceof Error && e.message ? e.message : 'Could not save the image');
		} finally {
			iconBusy = false;
			if (iconInput) iconInput.value = '';
		}
	}

	async function dropIcon() {
		iconBusy = true;
		try {
			await removePackIcon({ id });
		} catch (e) {
			toast.error(message(e, 'Could not remove the icon'));
		} finally {
			iconBusy = false;
		}
	}

	// what is typed, until the pack changes (a save, or another pack); then the saved values again
	let name = $derived(pack.name);
	let description = $derived(pack.description);

	const dirty = $derived(!!pack && (name !== pack.name || description !== pack.description));

	async function saveSettings() {
		try {
			await updateLocalPack({ id, name, description });
			toast.success('Saved');
		} catch (e) {
			toast.error(message(e, 'Could not save'));
		}
	}

	let nextMc = $state('');
	const versions = $derived(pack ? packMinecraftVersions(pack.loader) : null);
	const mcOptions = $derived((versions?.current ?? []).map((v) => ({ value: v, label: v })));
	const change = $derived(
		nextMc && pack && nextMc !== pack.mcVersion
			? previewPackVersionChange({ id, mcVersion: nextMc })
			: null
	);
	const dropServerPack = $derived(change?.current?.serverPack?.status === 'incompatible');
	const hasIncompatible = $derived(
		(change?.current?.incompatible.length ?? 0) > 0 || dropServerPack
	);
	let applying = $state(false);

	async function applyChange(dropIncompatible: boolean) {
		applying = true;
		try {
			const result = await applyPackVersionChange({ id, mcVersion: nextMc, dropIncompatible });
			toast.success(
				`Now on Minecraft ${nextMc}: ${result.updated} updated${result.removed ? `, ${result.removed} removed` : ''}`
			);
			nextMc = '';
		} catch (e) {
			toast.error(message(e, 'Could not change the version'));
		} finally {
			applying = false;
		}
	}

	let nextBuild = $state('');
	const builds = $derived(pack ? packLoaderBuilds({ id }) : null);
	const buildOptions = $derived(
		(builds?.current ?? []).map((b, i) => ({
			value: b,
			label: i === 0 ? `${b} (newest)` : b
		}))
	);
	let savingBuild = $state(false);

	async function saveBuild() {
		savingBuild = true;
		try {
			await setPackLoaderVersion({ id, loaderVersion: nextBuild });
			toast.success(`Now on ${pack.loader} ${nextBuild}`);
			nextBuild = '';
		} catch (e) {
			toast.error(message(e, 'Could not change the loader version'));
		} finally {
			savingBuild = false;
		}
	}

	async function removePack() {
		deleting = false;
		try {
			await deleteLocalPack({ id });
			toast.success('Pack deleted');
			await goto('/modpacks');
		} catch (e) {
			toast.error(message(e, 'Could not delete the pack'));
		}
	}
</script>

<div class="grid content-start gap-4">
	<Card.Root>
		<Card.Header>
			<Card.Title>Details</Card.Title>
		</Card.Header>
		<Card.Content class="grid max-w-xl gap-4">
			<Field.Field>
				<Field.Label for="pack-name">Name</Field.Label>
				<Input id="pack-name" bind:value={name} maxlength={60} autocomplete="off" />
			</Field.Field>
			<Field.Field>
				<Field.Label for="pack-description">Description</Field.Label>
				<Input id="pack-description" bind:value={description} maxlength={500} autocomplete="off" />
			</Field.Field>
			<div>
				<Button disabled={!dirty || !name.trim()} onclick={saveSettings}>Save</Button>
			</div>
		</Card.Content>
	</Card.Root>

	<Card.Root>
		<Card.Header>
			<Card.Title>Icon</Card.Title>
			<Card.Description>
				Shown for this pack and for the servers made from it. A PNG, JPEG or WebP of at most 2 MB,
				ideally square. It is not part of the downloaded .mrpack.
			</Card.Description>
		</Card.Header>
		<Card.Content class="flex flex-wrap items-center gap-4">
			<InstanceIcon loader={pack.loader} packIconUrl={pack.iconUrl} class="size-16" />
			<input
				bind:this={iconInput}
				type="file"
				accept="image/png,image/jpeg,image/webp"
				class="hidden"
				onchange={(e) => uploadIcon(e.currentTarget.files?.[0])}
			/>
			<div class="flex gap-2">
				<Button variant="outline" loading={iconBusy} onclick={() => iconInput?.click()}>
					<UploadIcon />{pack.iconUrl ? 'Change image' : 'Upload image'}
				</Button>
				{#if pack.iconUrl}
					<Button variant="destructive-ghost" disabled={iconBusy} onclick={dropIcon}>Remove</Button>
				{/if}
			</div>
		</Card.Content>
	</Card.Root>

	<Card.Root>
		<Card.Header>
			<Card.Title>Minecraft version</Card.Title>
			<Card.Description>
				Pick another version to see which mods carry over. It only changes once you apply it.
			</Card.Description>
		</Card.Header>
		<Card.Content class="grid max-w-xl gap-4">
			<Combobox options={mcOptions} bind:value={nextMc} placeholder="Currently {pack.mcVersion}" />
			{#if change}
				{#if change.loading && !change.current}
					<p class="text-sm text-muted-foreground">Checking each mod…</p>
				{:else if change.error}
					<p class="text-sm text-destructive" role="alert">Could not check that version.</p>
				{:else if change.current}
					<div class="grid gap-2 text-sm">
						<p>
							{change.current.compatible.length} of {pack.files.length} mods have a version for
							{nextMc}.
						</p>
						{#if change.current.unchecked}
							<p class="text-muted-foreground">
								{change.current.unchecked} files are not from Modrinth and are left as they are.
							</p>
						{/if}
						{#if hasIncompatible}
							<div class="grid gap-1 rounded-lg border border-warning/40 p-3">
								<p class="font-medium">No version for {nextMc}:</p>
								<ul class="list-inside list-disc text-muted-foreground">
									{#each change.current.incompatible as mod (mod.id)}
										<li>
											{mod.title}
										</li>
									{/each}
									{#if dropServerPack && change.current.serverPack}
										<li>{change.current.serverPack.title} (server pack)</li>
									{/if}
								</ul>
							</div>
						{/if}
					</div>
					<div class="flex flex-wrap gap-2">
						{#if hasIncompatible}
							<Button variant="destructive" loading={applying} onclick={() => applyChange(true)}>
								Remove those and change
							</Button>
						{:else}
							<Button loading={applying} onclick={() => applyChange(false)}>
								Change to {nextMc}
							</Button>
						{/if}
						<Button variant="ghost" onclick={() => (nextMc = '')}>Cancel</Button>
					</div>
				{/if}
			{/if}
		</Card.Content>
	</Card.Root>

	<Card.Root>
		<Card.Header>
			<Card.Title>Loader version</Card.Title>
			<Card.Description>
				The {pack.loader} build servers made from this pack install. Changing the Minecraft version
				moves it to that version's newest build.
			</Card.Description>
		</Card.Header>
		<Card.Content class="grid max-w-xl gap-4">
			{#if builds?.error}
				<p class="text-sm text-destructive" role="alert">Could not load the builds.</p>
			{:else}
				<Combobox
					options={buildOptions}
					bind:value={nextBuild}
					placeholder="Currently {pack.loaderVersion ?? 'none'}"
				/>
			{/if}
			{#if nextBuild && nextBuild !== pack.loaderVersion}
				<div class="flex flex-wrap gap-2">
					<Button loading={savingBuild} onclick={saveBuild}>Use {nextBuild}</Button>
					<Button variant="ghost" onclick={() => (nextBuild = '')}>Cancel</Button>
				</div>
			{/if}
		</Card.Content>
	</Card.Root>

	<Card.Root>
		<Card.Header>
			<Card.Title>Delete pack</Card.Title>
			<Card.Description>
				Removes the pack and its config files. Servers made from it are not touched.
			</Card.Description>
		</Card.Header>
		<Card.Footer>
			<Button variant="destructive-ghost" onclick={() => (deleting = true)}>Delete pack</Button>
		</Card.Footer>
	</Card.Root>
</div>

<AlertDialog.Root bind:open={deleting}>
	<AlertDialog.Content>
		<AlertDialog.Header>
			<AlertDialog.Title>Delete {pack.name}?</AlertDialog.Title>
			<AlertDialog.Description>This cannot be undone.</AlertDialog.Description>
		</AlertDialog.Header>
		<AlertDialog.Footer>
			<AlertDialog.Cancel>Cancel</AlertDialog.Cancel>
			<AlertDialog.Action variant="destructive" onclick={removePack}>Delete</AlertDialog.Action>
		</AlertDialog.Footer>
	</AlertDialog.Content>
</AlertDialog.Root>
