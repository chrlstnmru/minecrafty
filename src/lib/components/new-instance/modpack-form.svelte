<script lang="ts">
	import SearchIcon from '@tabler/icons-svelte/icons/search';
	import SearchOffIcon from '@tabler/icons-svelte/icons/search-off';
	import { untrack } from 'svelte';
	import { toast } from 'svelte-sonner';

	import type { ModSource } from '#lib/schemas/common.js';

	import Combobox from '#lib/components/combobox.svelte';
	import * as Form from '#lib/components/form/index.js';
	import InstanceIcon from '#lib/components/instance-icon.svelte';
	import SkeletonRows from '#lib/components/skeleton-rows.svelte';
	import { Badge } from '#lib/components/ui/badge/index.js';
	import { Button } from '#lib/components/ui/button/index.js';
	import * as Empty from '#lib/components/ui/empty/index.js';
	import * as Field from '#lib/components/ui/field/index.js';
	import * as InputGroup from '#lib/components/ui/input-group/index.js';
	import { Skeleton } from '#lib/components/ui/skeleton/index.js';
	import { Spinner } from '#lib/components/ui/spinner/index.js';
	import * as ToggleGroup from '#lib/components/ui/toggle-group/index.js';
	import * as Tooltip from '#lib/components/ui/tooltip/index.js';
	import { LOADERS, type Loader } from '#lib/loader-list.js';
	import {
		importModpack,
		modpackPreview,
		modpackVersions,
		searchModpacks
	} from '#lib/modpacks/modpacks.remote.js';
	import { importModpackSchema } from '#lib/schemas/modpack.js';
	import { hasCurseForgeKey } from '#lib/settings.remote.js';

	import EulaCheckbox from './eula-checkbox.svelte';

	let { onDone }: { onDone: () => void } = $props();

	const {
		source: sourceField,
		projectId: projectIdField,
		versionId: versionIdField,
		name,
		port,
		ramMaxMb,
		eulaAccepted
	} = importModpack.fields;

	const PAGE_SIZE = 20;
	const number = new Intl.NumberFormat('en', { notation: 'compact' });
	const megabytes = (bytes: number) => `${Math.max(1, Math.round(bytes / 1024 / 1024))} MB`;

	const cfKey = hasCurseForgeKey();
	const curseforgeConfigured = $derived(cfKey.current ?? false);
	let source = $state<ModSource>('modrinth');
	const activeSource = $derived<ModSource>(curseforgeConfigured ? source : 'modrinth');

	let query = $state('');
	let debounced = $state('');
	let limit = $state(PAGE_SIZE);

	// wait for a pause in typing before asking the provider
	$effect(() => {
		const value = query;
		const timer = setTimeout(() => {
			debounced = value;
			limit = PAGE_SIZE;
		}, 300);
		return () => clearTimeout(timer);
	});

	type Picked = { projectId: string; title: string; iconUrl: string | null; author: string };
	let picked = $state<Picked | null>(null);
	let versionId = $state('');

	const results = $derived(
		picked ? null : searchModpacks({ query: debounced, limit, source: activeSource })
	);
	const versions = $derived(
		picked ? modpackVersions({ projectId: picked.projectId, source: activeSource }) : null
	);
	const preview = $derived(
		versionId && picked
			? modpackPreview({ versionId, source: activeSource, projectId: picked.projectId })
			: null
	);

	// default to the newest stable version once the list arrives
	$effect(() => {
		const list = versions?.current;
		if (!list?.length || list.some((v) => v.id === versionId)) return;
		versionId = (list.find((v) => v.versionType === 'release') ?? list[0]).id;
	});

	// the form follows the selection: hidden source/project/version, and pack title as default name
	$effect(() => {
		sourceField.set(activeSource);
		projectIdField.set(picked?.projectId ?? '');
		versionIdField.set(versionId);
	});
	// only when a pack is picked: choosing another version must not overwrite a name typed since
	$effect(() => {
		const title = picked?.title;
		// untracked: setting the field reads its value, which would re-run this on every keystroke
		if (title) untrack(() => name.set(title));
	});

	function change() {
		picked = null;
		versionId = '';
	}

	// the loader is shown as an icon beside the label, not in it
	const versionLabel = (v: {
		versionNumber: string;
		gameVersions: string[];
		versionType: string;
	}) =>
		`${v.versionNumber} · ${v.gameVersions.at(-1) ?? '?'}${v.versionType === 'release' ? '' : ` (${v.versionType})`}`;

	// the loaders of a version that the panel has an icon for (Modrinth also lists bukkit, spigot, ...)
	const knownLoaders = (loaders: string[]) =>
		loaders.filter((l): l is Loader => (LOADERS as readonly string[]).includes(l));
</script>

{#if !picked}
	<div class="flex min-h-0 flex-1 flex-col gap-3">
		<div class="flex shrink-0 flex-wrap items-center gap-2">
			<InputGroup.Root class="min-w-0 flex-1">
				<InputGroup.Addon align="inline-start">
					{#if results?.loading}<Spinner />{:else}<SearchIcon />{/if}
				</InputGroup.Addon>
				<InputGroup.Input
					bind:value={query}
					placeholder="Search {activeSource === 'curseforge' ? 'CurseForge' : 'Modrinth'} modpacks…"
					autocomplete="off"
					spellcheck="false"
				/>
			</InputGroup.Root>
			<ToggleGroup.Root
				type="single"
				variant="outline"
				size="sm"
				aria-label="Modpack source"
				value={activeSource}
				onValueChange={(next) => {
					if (next === 'modrinth' || (next === 'curseforge' && curseforgeConfigured)) {
						source = next;
						limit = PAGE_SIZE;
					}
				}}
			>
				<ToggleGroup.Item value="modrinth" class="data-[state=on]:bg-primary/15">
					Modrinth
				</ToggleGroup.Item>
				{#if curseforgeConfigured}
					<ToggleGroup.Item value="curseforge" class="data-[state=on]:bg-primary/15">
						CurseForge
					</ToggleGroup.Item>
				{:else}
					<Tooltip.Root>
						<Tooltip.Trigger>
							{#snippet child({ props })}
								<span {...props} class="inline-flex">
									<ToggleGroup.Item value="curseforge" disabled>CurseForge</ToggleGroup.Item>
								</span>
							{/snippet}
						</Tooltip.Trigger>
						<Tooltip.Content>
							Add a CurseForge API key in Settings to browse CurseForge.
						</Tooltip.Content>
					</Tooltip.Root>
				{/if}
			</ToggleGroup.Root>
		</div>
		{#if results?.error}
			<p class="text-sm text-destructive" role="alert">Search failed. Try again shortly.</p>
		{/if}
		<div class="-mx-1 min-h-0 min-w-0 flex-1 overflow-y-auto px-1">
			{#if !results?.current && !results?.error}<SkeletonRows count={6} />{/if}
			{#each results?.current?.hits ?? [] as hit (hit.project_id)}
				<button
					type="button"
					class="flex w-full min-w-0 items-center gap-3 rounded-lg p-2 text-start hover:bg-muted/60"
					onclick={() =>
						(picked = {
							projectId: hit.project_id,
							title: hit.title,
							iconUrl: hit.icon_url,
							author: hit.author
						})
					}
				>
					{#if hit.icon_url}
						<img src={hit.icon_url} alt="" class="size-10 shrink-0 rounded-md bg-muted" />
					{:else}
						<div class="size-10 shrink-0 rounded-md bg-muted"></div>
					{/if}
					<span class="min-w-0 flex-1">
						<span class="flex min-w-0 items-baseline gap-2">
							<span class="truncate text-sm font-medium">{hit.title}</span>
							{#if hit.server_side === 'unsupported'}
								<Badge variant="warning">Client only</Badge>
							{/if}
							<span class="shrink-0 text-xs text-muted-foreground">
								{number.format(hit.downloads)} downloads
							</span>
						</span>
						<span class="line-clamp-1 text-xs text-muted-foreground">{hit.description}</span>
					</span>
				</button>
			{:else}
				{#if results?.current}
					<Empty.Root class="border">
						<Empty.Header>
							<Empty.Media variant="icon"><SearchOffIcon /></Empty.Media>
							<Empty.Title>No modpacks found</Empty.Title>
							<Empty.Description>Try a different search.</Empty.Description>
						</Empty.Header>
					</Empty.Root>
				{/if}
			{/each}
			{#if results?.current && results.current.hits.length < results.current.total}
				<div class="py-2">
					<Button variant="outline" size="sm" onclick={() => (limit += PAGE_SIZE)}>
						Show more
					</Button>
				</div>
			{/if}
		</div>
	</div>
{:else}
	<Form.Root
		schema={importModpackSchema}
		remoteFunction={importModpack}
		class="flex min-h-0 flex-1 flex-col gap-4"
		onSubmitted={(succeeded) => {
			if (!succeeded) return;
			toast.success(`Importing ${picked?.title}`, {
				description: 'It appears in the list and keeps installing in the background.'
			});
			onDone();
		}}
	>
		{#snippet children({ pending })}
			<div class="-mx-1 flex min-h-0 min-w-0 flex-1 flex-col gap-4 overflow-y-auto px-1">
				<div class="flex items-center gap-3">
					{#if picked?.iconUrl}
						<img src={picked.iconUrl} alt="" class="size-10 shrink-0 rounded-md bg-muted" />
					{:else}
						<div class="size-10 shrink-0 rounded-md bg-muted"></div>
					{/if}
					<div class="min-w-0 flex-1">
						<div class="truncate text-sm font-medium">{picked?.title}</div>
						<div class="text-xs text-muted-foreground">by {picked?.author}</div>
					</div>
					<Button type="button" variant="ghost" size="sm" onclick={change}>Change</Button>
				</div>

				<input {...sourceField.as('text')} type="hidden" value={activeSource} />
				<input {...projectIdField.as('text')} type="hidden" value={picked?.projectId ?? ''} />
				<input {...versionIdField.as('text')} type="hidden" value={versionId} />
				<Field.Field data-invalid={!!versionIdField.issues()?.length}>
					<Field.Label for="modpack-version">Version</Field.Label>
					<Combobox
						id="modpack-version"
						bind:value={versionId}
						disabled={!versions?.current}
						options={(versions?.current ?? []).map((v) => ({
							value: v.id,
							label: versionLabel(v),
							// not shown, but typing "fabric" still finds the versions for it
							search: v.loaders.join(' '),
							loaders: knownLoaders(v.loaders)
						}))}
					>
						{#snippet option(version)}
							<span class="flex shrink-0 items-center gap-0.5">
								{#each version.loaders as loader (loader)}
									<InstanceIcon {loader} class="size-5 p-0.5" />
								{/each}
							</span>
							<span class="truncate">{version.label}</span>
						{/snippet}
					</Combobox>
					<Field.Error errors={versionIdField.issues()} />
				</Field.Field>

				<div class="rounded-lg border bg-muted/30 p-3 text-sm">
					{#if preview?.loading && !preview.current}
						<div class="grid gap-2" role="status" aria-label="Reading the modpack">
							<Skeleton class="h-4 w-1/2" />
							<Skeleton class="h-4 w-2/3" />
							<Skeleton class="h-4 w-1/3" />
						</div>
					{:else if preview?.error}
						<p class="text-destructive" role="alert">
							{(preview.error as { body?: { message?: string } }).body?.message ??
								'Could not read this modpack version.'}
						</p>
					{:else if preview?.current}
						{const s = $derived(preview.current)}
						<dl class="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1">
							<dt class="text-muted-foreground">Minecraft</dt>
							<dd>{s.mcVersion}</dd>
							<dt class="text-muted-foreground">Loader</dt>
							<dd>
								<Badge
									variant="muted"
									data-loader={s.loader}
									class="gap-1 loader-badge pl-1 capitalize"
								>
									<InstanceIcon loader={s.loader} class="size-3.5 bg-transparent p-0" />
									{s.loader}
								</Badge>
								{#if s.loaderVersion}
									<span class="text-muted-foreground">{s.loaderVersion}</span>
								{/if}
							</dd>
							{#if s.serverPack}
								<dt class="text-muted-foreground">Server pack</dt>
								<dd>
									Official server pack ({s.overrides} files{s.downloadBytes
										? `, ${megabytes(s.downloadBytes)}`
										: ''}, no manual uploads)
								</dd>
							{:else}
								<dt class="text-muted-foreground">Downloads</dt>
								<dd>
									{s.files} files{s.downloadBytes ? `, ${megabytes(s.downloadBytes)}` : ''}
									{#if s.clientOnly}
										<span class="text-muted-foreground">({s.clientOnly} client only)</span>
									{/if}
								</dd>
								{#if s.overrides}
									<dt class="text-muted-foreground">Config</dt>
									<dd>{s.overrides} files copied from the pack</dd>
								{/if}
								{#if s.blockedCount}
									<dt class="text-muted-foreground">Manual</dt>
									<dd class="text-warning">
										{s.blockedCount}
										{s.blockedCount === 1 ? 'file needs' : 'files need'} manual upload after install
									</dd>
								{/if}
							{/if}
						</dl>
					{/if}
				</div>

				<Field.Group>
					<Form.Input label="Name" field={name} />
					<div class="grid grid-cols-2 gap-4">
						<Form.Input label="Port" type="number" field={port} />
						<Form.Input label="Max RAM (MB)" type="number" field={ramMaxMb} />
					</div>
					<EulaCheckbox field={eulaAccepted} />
					<Form.Errors form={importModpack} />
				</Field.Group>
			</div>
			<Button
				type="submit"
				class="w-full shrink-0"
				disabled={!preview?.current}
				loading={pending > 0}
			>
				Import modpack
			</Button>
		{/snippet}
	</Form.Root>
{/if}
