import { command, form, query } from '$app/server';
import { error, invalid } from '@sveltejs/kit';

import { can } from '#lib/roles/server/access.js';
import * as roles from '#lib/roles/server/roles.js';
import { idSchema } from '#lib/schemas/common.js';
import { newRoleSchema, saveRolesSchema } from '#lib/schemas/roles.js';
import { record } from '#lib/server/audit.js';
import { requirePanel } from '#lib/server/auth.js';

function mutate<T>(fn: () => T): T {
	try {
		return fn();
	} catch (e) {
		if (e instanceof roles.RoleForbiddenError) error(403, e.message);
		error(400, e instanceof Error ? e.message : 'Something went wrong');
	}
}

export const listRoles = query(() => {
	const user = requirePanel('roles.read');
	return roles.listRoles(user);
});

/** What the caller may do on the roles page as a whole. */
export const getRoleAccess = query(() => {
	const user = requirePanel('roles.read');
	return { isOwner: user.role === 'owner', canWrite: can(user, 'roles.write') };
});

/** "New role": a name only, placed at the bottom with no permissions. */
export const addRole = form(newRoleSchema, async ({ name }, issue) => {
	const user = requirePanel('roles.write');
	let created: ReturnType<typeof roles.createRole>;
	try {
		created = roles.createRole(user, name);
	} catch (e) {
		if (e instanceof roles.RoleForbiddenError) error(403, e.message);
		if (e instanceof roles.RoleNameError) invalid(issue.name(e.message));
		invalid(e instanceof Error ? e.message : 'Could not create the role.');
	}
	record({ action: 'role.create', summary: `Created the role ${name}` });
	await listRoles().refresh();
	return { id: created.id };
});

/** Saves the roles page in one go: a new order and any number of edited roles, all or nothing. */
export const saveRoles = command(saveRolesSchema, async ({ order, roles: edits }) => {
	const user = requirePanel('roles.write');
	const result = mutate(() => roles.saveRoles(user, { order, edits }));
	for (const change of result.changes) {
		const label =
			change.name !== change.previousName
				? `${change.previousName} (now ${change.name})`
				: change.previousName;
		record({
			action: 'role.change',
			summary: `Changed the role ${label}${change.permissionsChanged ? ': permissions' : ''}`
		});
	}
	if (result.reordered && !result.changes.length)
		record({ action: 'role.reorder', summary: 'Reordered the roles' });
	await listRoles().refresh();
});

export const removeRole = command(idSchema, async (id) => {
	const user = requirePanel('roles.write');
	const deleted = mutate(() => roles.deleteRole(user, id));
	record({ action: 'role.delete', summary: `Deleted the role ${deleted.name}` });
	await listRoles().refresh();
});
