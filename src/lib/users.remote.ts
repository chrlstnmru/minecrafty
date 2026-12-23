import { command, form, query } from '$app/server';
import { invalid } from '@sveltejs/kit';

import { listAssignments } from '#lib/roles/server/access.js';
import { idSchema } from '#lib/schemas/common.js';
import {
	addUserSchema,
	grantRoleSchema,
	userAccessSchema,
	userIdsSchema,
	userPasswordSchema
} from '#lib/schemas/users.js';
import { record } from '#lib/server/audit.js';
import { requirePanel, requireUser } from '#lib/server/auth.js';
import { userFacing } from '#lib/server/http.js';
import * as admin from '#lib/server/user-admin.js';

const where = (instanceId: number | null) =>
	instanceId === null ? 'on every server' : 'on the server';

/** Every account, with what the caller may do to each (judged by rank). */
export const allUsers = query(async () => {
	const actor = requirePanel('users.read');
	return admin.listUsers(actor);
});

export const addAccount = form(addUserSchema, async ({ username, _password }) => {
	const actor = requirePanel('users.write');
	try {
		await admin.addUser(actor, username, _password);
	} catch (e) {
		invalid(e instanceof Error ? e.message : 'Could not add the user');
	}
	record({ action: 'user.add', summary: `Added the user ${username}` });
	await allUsers().refresh();
});

export const setUserPassword = command(userPasswordSchema, async ({ id, password }) => {
	// anyone may change their own password; someone else's needs users.write and more rank
	const me = requireUser();
	if (id !== me.id) requirePanel('users.write');
	const changed = await userFacing(() => admin.changePassword(me, id, password));
	record({
		action: 'user.password',
		summary: changed.self
			? 'Changed their own password'
			: `Changed the password of ${changed.username}`
	});
});

/** Deletes several accounts. Each one is checked on its own; the ones the caller may not delete are skipped and reported. */
export const deleteAccounts = command(userIdsSchema, async (ids) => {
	const actor = requirePanel('users.write');
	const result = admin.deleteUsers(actor, ids);
	for (const user of result.deleted)
		record({ action: 'user.delete', summary: `Deleted the user ${user.username}` });
	await allUsers().refresh();
	return { deleted: result.deleted.length, skipped: result.skipped };
});

/** Gives one role to several people, on a server or panel-wide (null), keeping the roles they already have there. */
export const grantRoleToUsers = command(
	grantRoleSchema,
	async ({ userIds, roleId, instanceId }) => {
		const actor = requirePanel('roles.assign');
		const result = admin.grantRoleToUsers(actor, { userIds, roleId, instanceId });
		for (const user of result.granted)
			record({
				action: 'role.assign',
				summary: `Gave ${user.username} the role ${result.roleName} ${where(instanceId)}`,
				instanceId
			});
		await allUsers().refresh();
		return { granted: result.granted.length, skipped: result.skipped };
	}
);

export const userAccess = query(idSchema, async (userId) => {
	requirePanel('users.read');
	return listAssignments(userId);
});

/** Sets the roles a user has on an instance (null: panel-wide). Each role added or removed must be one the caller may assign. */
export const setUserAccess = command(userAccessSchema, async ({ userId, instanceId, roleIds }) => {
	const actor = requirePanel('roles.assign');
	const result = await userFacing(async () =>
		admin.setUserAccess(actor, { userId, instanceId, roleIds })
	);
	for (const role of result.added)
		record({
			action: 'role.assign',
			summary: `Gave ${result.username} the role ${role.name} ${where(instanceId)}`,
			instanceId
		});
	for (const role of result.removed)
		record({
			action: 'role.unassign',
			summary: `Took the role ${role.name} from ${result.username} ${where(instanceId)}`,
			instanceId
		});
	await userAccess(userId).refresh();
	await allUsers().refresh();
});
