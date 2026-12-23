import { and, count, desc, eq, inArray, ne } from 'drizzle-orm';

import { listAssignments, setAssignments, type Actor } from '#lib/roles/server/access.js';
import { canActOnRecord, canAddUser, canAssignRole } from '#lib/roles/server/grants.js';

import { db } from './db';
import { roleAssignments, roles, sessions, users } from './db/schema';
import { ForbiddenError } from './http';

// Actor-aware user management and role assignment. Enforces rank and grant rules from
// roles/server/grants.ts so users.remote.ts stays a thin auth-guard and audit shell.

export type Role = 'owner' | 'user';

/** Thrown when an actor lacks permission or rank to manage a user or assign a role. */
export class UserForbiddenError extends ForbiddenError {}

export type UserRow = {
	id: number;
	username: string;
	role: Role;
	createdAt: Date;
	assignments: number;
};

export type ActorUserRow = UserRow & {
	canManage: boolean;
	canAssign: boolean;
};

/** Every account, newest first, with assignment counts and optional per-actor capabilities. */
export function listUsers(): UserRow[];
export function listUsers(actor: Actor): ActorUserRow[];
export function listUsers(actor?: Actor): UserRow[] | ActorUserRow[] {
	const list = db
		.select({
			id: users.id,
			username: users.username,
			role: users.role,
			createdAt: users.createdAt,
			assignments: count(roleAssignments.id)
		})
		.from(users)
		.leftJoin(roleAssignments, eq(roleAssignments.userId, users.id))
		.groupBy(users.id)
		.orderBy(desc(users.createdAt), desc(users.id))
		.all();
	if (!actor) return list;
	return list.map((u) => ({
		...u,
		canManage: canActOnRecord(actor, 'users.write', { userId: u.id }).ok,
		canAssign: canActOnRecord(actor, 'roles.assign', { userId: u.id }).ok
	}));
}

const usernameOf = (id: number) =>
	db.select({ username: users.username }).from(users).where(eq(users.id, id)).get()?.username ??
	'a user';

const roleNamesById = (ids: readonly number[]) => {
	if (!ids.length) return new Map<number, string>();
	return new Map(
		db
			.select({ id: roles.id, name: roles.name })
			.from(roles)
			.where(inArray(roles.id, [...ids]))
			.all()
			.map((r) => [r.id, r.name])
	);
};

/** Stores an account with its password hashed. Kept apart from auth.ts, which needs the request. There is only ever one owner: the account made at setup. */
export async function createAccount(username: string, password: string, role: Role) {
	if (role === 'owner' && db.select().from(users).where(eq(users.role, 'owner')).get())
		throw new Error('There is already an owner');
	const passwordHash = await Bun.password.hash(password, 'argon2id');
	return db.insert(users).values({ username, passwordHash, role }).returning().get();
}

/** Adds a plain user, who can do nothing until they are given a role. */
export async function addUser(actor: Actor, username: string, password: string) {
	const allowed = canAddUser(actor);
	if (!allowed.ok) throw new UserForbiddenError(allowed.reason ?? 'Not allowed');
	if (db.select().from(users).where(eq(users.username, username)).get())
		throw new Error('That username is taken');
	const user = await createAccount(username, password, 'user');
	return { id: user.id, username: user.username, role: user.role };
}

/** Signs a user out everywhere, for when their password changes. */
const endSessions = (userId: number) =>
	db.delete(sessions).where(eq(sessions.userId, userId)).run();

/** Changes a user's password. Self-changes are always allowed and keep sessions; others require rank and sign out everywhere. */
export async function changePassword(actor: Actor, userId: number, password: string) {
	const self = userId === actor.id;
	if (!self) {
		const check = canActOnRecord(actor, 'users.write', { userId });
		if (!check.ok) throw new UserForbiddenError(check.reason ?? 'Not allowed');
	}
	const user = db.select().from(users).where(eq(users.id, userId)).get();
	if (!user) throw new Error('User not found');
	const passwordHash = await Bun.password.hash(password, 'argon2id');
	db.update(users).set({ passwordHash }).where(eq(users.id, userId)).run();
	// someone changing their own password stays signed in; anyone else is signed out everywhere
	if (!self) endSessions(userId);
	return { id: user.id, username: user.username, self };
}

/** Deletes accounts the actor may manage; returns each deleted user and any skipped with reasons. */
export function deleteUsers(actor: Actor, ids: readonly number[]) {
	const deleted: { id: number; username: string }[] = [];
	const skipped: { id: number; reason: string }[] = [];
	for (const id of ids) {
		const check = canActOnRecord(actor, 'users.write', { userId: id });
		if (!check.ok) {
			skipped.push({ id, reason: check.reason ?? 'Not allowed' });
			continue;
		}
		const user = db.select().from(users).where(eq(users.id, id)).get();
		if (!user) {
			skipped.push({ id, reason: 'User not found' });
			continue;
		}
		if (id === actor.id) {
			skipped.push({ id, reason: 'You cannot delete your own account' });
			continue;
		}
		if (user.role === 'owner') {
			skipped.push({ id, reason: 'The owner cannot be deleted' });
			continue;
		}
		// sessions and granted access go with the account (cascade)
		db.delete(users)
			.where(and(eq(users.id, id), ne(users.id, actor.id)))
			.run();
		deleted.push({ id: user.id, username: user.username });
	}
	return { deleted, skipped };
}

/** Gives one role to several users (panel-wide if `instanceId` is null), keeping their existing roles there. */
export function grantRoleToUsers(
	actor: Actor,
	params: { userIds: readonly number[]; roleId: number; instanceId: number | null }
) {
	const { userIds, roleId, instanceId } = params;
	const roleName = roleNamesById([roleId]).get(roleId) ?? 'a role';
	const granted: { id: number; username: string }[] = [];
	const skipped: { id: number; reason: string }[] = [];
	for (const id of userIds) {
		const check = canAssignRole(actor, { subjectUserId: id, roleId, instanceId });
		if (!check.ok) {
			skipped.push({ id, reason: check.reason ?? 'Not allowed' });
			continue;
		}
		const have = listAssignments(id)
			.filter((a) => a.instanceId === instanceId)
			.map((a) => a.roleId);
		setAssignments(id, instanceId, [...new Set([...have, roleId])]);
		granted.push({ id, username: usernameOf(id) });
	}
	return { roleName, granted, skipped };
}

/** Replaces a user's roles on an instance (or panel-wide for null), checking every added or removed role first. */
export function setUserAccess(
	actor: Actor,
	params: { userId: number; instanceId: number | null; roleIds: number[] }
) {
	const { userId, instanceId } = params;
	const nextIds = [...new Set(params.roleIds)];
	const before = listAssignments(userId)
		.filter((a) => a.instanceId === instanceId)
		.map((a) => a.roleId);
	const addedIds = nextIds.filter((r) => !before.includes(r));
	const removedIds = before.filter((r) => !nextIds.includes(r));
	const changedIds = [...addedIds, ...removedIds];

	for (const roleId of changedIds) {
		const check = canAssignRole(actor, { subjectUserId: userId, roleId, instanceId });
		if (!check.ok) throw new UserForbiddenError(check.reason ?? 'Not allowed');
	}

	setAssignments(userId, instanceId, nextIds);

	const names = roleNamesById(changedIds);
	const describe = (id: number) => ({ id, name: names.get(id) ?? 'a role' });
	return {
		username: usernameOf(userId),
		added: addedIds.map(describe),
		removed: removedIds.map(describe)
	};
}
