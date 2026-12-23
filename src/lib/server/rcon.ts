import type { Socket } from 'bun';

// Minecraft's Source RCON client and per-instance connection pool: packets of
// [length][id][type][body]\0\0, little-endian, kept open between commands so polling does not
// flood the console with connect/disconnect lines.

const AUTH = 3;
const COMMAND = 2;
const RESPONSE = 0;
// a type the server does not know answers every packet before it, which is how the end of a
// reply split over several packets is found
const SENTINEL = 200;
const AUTH_ID = 1;
const IDLE_MS = 60_000;

export type RconTarget = { host?: string; port: number; password: string };

export class RconError extends Error {
	constructor(
		message: string,
		readonly kind: 'refused' | 'auth' | 'timeout' | 'closed' | 'protocol'
	) {
		super(message);
	}
}

function packet(id: number, type: number, body: string) {
	const text = new TextEncoder().encode(body);
	const out = new Uint8Array(14 + text.length);
	const view = new DataView(out.buffer);
	view.setInt32(0, 10 + text.length, true);
	view.setInt32(4, id, true);
	view.setInt32(8, type, true);
	out.set(text, 12);
	return out;
}

type Reply = { id: number; type: number; body: string };

/** Collects bytes from the socket and hands back whole packets as they complete. */
function reader() {
	let buffer = new Uint8Array(0);
	return (chunk: Uint8Array): Reply[] => {
		const joined = new Uint8Array(buffer.length + chunk.length);
		joined.set(buffer);
		joined.set(chunk, buffer.length);
		buffer = joined;
		const replies: Reply[] = [];
		while (buffer.length >= 4) {
			const view = new DataView(buffer.buffer, buffer.byteOffset, buffer.byteLength);
			const length = view.getInt32(0, true);
			if (length < 10 || length > 8192) throw new RconError('Not an RCON server', 'protocol');
			if (buffer.length < 4 + length) break;
			replies.push({
				id: view.getInt32(4, true),
				type: view.getInt32(8, true),
				body: new TextDecoder().decode(buffer.subarray(12, 4 + length - 2))
			});
			buffer = buffer.slice(4 + length);
		}
		return replies;
	};
}

type RconConnection = {
	run(command: string): Promise<string>;
	readonly open: boolean;
	close(): void;
};

/**
 * Connects and logs in. Commands go one at a time, each in turn: Minecraft answers a connection in
 * order, so overlapping ones would mix up their replies. A command that times out ends the
 * connection, because its late reply would otherwise be taken for the next command's.
 */
async function openRcon(target: RconTarget, timeoutMs = 5000): Promise<RconConnection> {
	const waiting = new Map<number, (reply: Reply) => void>();
	const parse = reader();
	let failure: RconError | null = null;
	let closed = false;

	const fail = (error: RconError) => {
		failure ??= error;
		for (const wake of waiting.values()) wake({ id: -2, type: -1, body: '' });
	};

	const socket = await new Promise<Socket>((resolve, reject) => {
		const refused = new RconError(
			`Nothing is listening for RCON on port ${target.port}`,
			'refused'
		);
		// a host that drops packets never refuses, so connecting needs its own limit
		const giveUp = setTimeout(
			() => reject(new RconError('Could not reach RCON in time', 'timeout')),
			timeoutMs
		);
		Bun.connect({
			hostname: target.host ?? '127.0.0.1',
			port: target.port,
			socket: {
				data(_socket, data) {
					try {
						for (const reply of parse(data)) {
							// a refused password is answered with id -1 instead of the id that was sent
							const wake =
								waiting.get(reply.id) ?? (reply.id === -1 ? waiting.get(AUTH_ID) : undefined);
							wake?.(reply);
						}
					} catch (e) {
						fail(e as RconError);
					}
				},
				close() {
					closed = true;
					fail(new RconError('The server closed the RCON connection', 'closed'));
				},
				error(_socket, error) {
					failure ??= new RconError(error.message, 'closed');
				},
				connectError() {
					clearTimeout(giveUp);
					reject(refused);
				}
			}
		}).then(
			(connected) => {
				clearTimeout(giveUp);
				resolve(connected);
			},
			() => {
				clearTimeout(giveUp);
				reject(refused);
			}
		);
	});

	const close = () => {
		failure ??= new RconError('The RCON connection was closed', 'closed');
		if (!closed) socket.end();
		closed = true;
	};

	/** Waits for `settled`, ending the connection if it takes longer than the timeout. */
	const limited = async <T>(settled: Promise<T>) => {
		const timer = setTimeout(() => {
			fail(new RconError('RCON did not answer in time', 'timeout'));
			close();
		}, timeoutMs);
		try {
			return await settled;
		} finally {
			clearTimeout(timer);
		}
	};

	let next = AUTH_ID + 1;
	try {
		const auth = await limited(
			new Promise<Reply>((resolve, reject) => {
				waiting.set(AUTH_ID, (reply) => (reply.id === -2 ? reject(failure) : resolve(reply)));
				socket.write(packet(AUTH_ID, AUTH, target.password));
			})
		);
		waiting.delete(AUTH_ID);
		if (auth.id === -1) throw new RconError('RCON refused the password', 'auth');
	} catch (e) {
		close();
		throw e;
	}

	const send = async (command: string) => {
		if (failure) throw failure;
		const id = next++;
		const end = next++;
		const parts: string[] = [];
		const done = new Promise<void>((resolve, reject) => {
			waiting.set(id, (reply) => {
				if (reply.id === -2) return reject(failure);
				if (reply.type !== RESPONSE) return;
				// Minecraft reads one packet at a time and drops a client whose read holds two, so
				// the sentinel waits for the reply to start; the server writes every part of it
				// before reading the sentinel
				if (!parts.length) socket.write(packet(end, SENTINEL, ''));
				parts.push(reply.body);
			});
			waiting.set(end, (reply) => (reply.id === -2 ? reject(failure) : resolve()));
		});
		socket.write(packet(id, COMMAND, command));
		try {
			await limited(done);
		} finally {
			waiting.delete(id);
			waiting.delete(end);
		}
		return parts.join('');
	};

	let queue: Promise<unknown> = Promise.resolve();
	return {
		run(command) {
			const result = queue.then(() => send(command));
			queue = result.catch(() => {});
			return result;
		},
		get open() {
			return !failure && !closed;
		},
		close
	};
}

type Session = {
	key: string;
	connection: Promise<RconConnection>;
	idle?: ReturnType<typeof setTimeout>;
};

const sessions = new Map<number, Session>();

const keyOf = (target: RconTarget) => `${target.host ?? ''}:${target.port}:${target.password}`;

function drop(instanceId: number, session: Session) {
	clearTimeout(session.idle);
	if (sessions.get(instanceId) === session) sessions.delete(instanceId);
	session.connection.then((c) => c.close()).catch(() => {});
}

/** The server's open connection, or a new one when there is none, it ended, or RCON moved. */
async function connectionFor(instanceId: number, target: RconTarget, timeoutMs: number) {
	const key = keyOf(target);
	const current = sessions.get(instanceId);
	if (current) {
		if (current.key === key) {
			const connection = await current.connection.catch(() => null);
			if (connection?.open) return { session: current, connection };
		}
		drop(instanceId, current);
	}
	const session: Session = { key, connection: openRcon(target, timeoutMs) };
	sessions.set(instanceId, session);
	try {
		return { session, connection: await session.connection };
	} catch (e) {
		drop(instanceId, session);
		throw e;
	}
}

/**
 * Runs a command on the server's kept connection, opening one when needed. A connection that has
 * ended (the server restarted, say) is replaced before the command is sent, so nothing is sent twice.
 * The connection closes after a minute with no commands.
 */
export async function rconCommand(
	instanceId: number,
	target: RconTarget,
	command: string,
	timeoutMs = 5000
) {
	const { session, connection } = await connectionFor(instanceId, target, timeoutMs);
	clearTimeout(session.idle);
	try {
		return await connection.run(command);
	} finally {
		if (connection.open && sessions.get(instanceId) === session) {
			session.idle = setTimeout(() => drop(instanceId, session), IDLE_MS);
			session.idle.unref?.();
		} else {
			drop(instanceId, session);
		}
	}
}

/** Closes every kept connection; for tests. */
export function closeAllRcon() {
	for (const [id, session] of sessions) drop(id, session);
}
