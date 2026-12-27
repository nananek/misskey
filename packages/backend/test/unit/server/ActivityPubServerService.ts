/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import Fastify, { type FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { IdService } from '@/core/IdService.js';
import { genAidx } from '@/misc/id/aidx.js';
import { ActivityPubServerService } from '@/server/ActivityPubServerService.js';

const config = {
	url: 'https://misskey.test',
	host: 'misskey.test',
	id: 'aidx',
};

function matchesWhere(row: Record<string, any>, where: Record<string, any>): boolean {
	return Object.entries(where).every(([key, expected]) => {
		const actual = row[key];
		if (expected != null && typeof expected === 'object' && '_type' in expected) {
			switch (expected._type) {
				case 'isNull': return actual == null;
				case 'not': return actual != null;
				case 'in': return expected._value.includes(actual);
				case 'moreThan': return actual > expected._value;
				default: throw new Error(`unsupported operator: ${expected._type}`);
			}
		}
		return actual === expected;
	});
}

describe('ActivityPubServerService', () => {
	let fastify: FastifyInstance;
	let users: any[];
	let notes: any[];
	let pinings: any[];
	let reactions: any[];
	let followings: any[];
	let followRequests: any[];
	let outboxNotes: any[];
	let meta: any;

	const noteByText = (text: string) => notes.find(n => n.text === text);

	function makeUser(username: string, overrides: Record<string, any> = {}) {
		return {
			id: genAidx(Date.now()),
			username,
			usernameLower: username,
			host: null,
			uri: null,
			isSuspended: false,
			isDeleted: false,
			requireSigninToViewContents: false,
			makeNotesHiddenBefore: null,
			makeNotesFollowersOnlyBefore: null,
			followersCount: 0,
			followingCount: 0,
			...overrides,
		};
	}

	function makeNote(user: any, text: string, createdAt: number, overrides: Record<string, any> = {}) {
		return {
			id: genAidx(createdAt),
			userId: user.id,
			userHost: user.host,
			user,
			text,
			visibility: 'public',
			localOnly: false,
			uri: null,
			renoteId: null,
			replyId: null,
			...overrides,
		};
	}

	beforeEach(async () => {
		users = [];
		notes = [];
		pinings = [];
		reactions = [];
		followings = [];
		followRequests = [];
		outboxNotes = [];
		meta = { federation: 'all', enableFanoutTimeline: false, ugcVisibilityForVisitor: 'all' };

		const findOneBy = (rows: () => any[]) => async (where: Record<string, any>) =>
			rows().find(row => matchesWhere(row, where)) ?? null;

		const notesRepository = {
			findOne: async ({ where }: any) => notes.find(note => matchesWhere(note, where)) ?? null,
			count: async ({ where }: any) => notes.filter(note => matchesWhere(note, where)).length,
			createQueryBuilder: () => {
				const qb: any = {
					andWhere: () => qb,
					limit: () => qb,
					getMany: async () => outboxNotes,
				};
				return qb;
			},
		};

		const apRendererService = {
			renderNote: async (note: any) => ({ id: `${config.url}/notes/${note.id}`, type: 'Note', content: note.text }),
			renderCreate: (object: any, note: any) => ({ id: `${config.url}/notes/${note.id}/activity`, type: 'Create', object }),
			renderAnnounce: (object: any, note: any) => ({ id: `${config.url}/notes/${note.id}/activity`, type: 'Announce', object }),
			renderOrderedCollection: (id: string, totalItems: number, first?: string, last?: string, orderedItems?: any[]) =>
				({ id, type: 'OrderedCollection', totalItems, first, last, orderedItems }),
			renderOrderedCollectionPage: (id: string, totalItems: number, orderedItems: any[], partOf: string, prev?: string, next?: string) =>
				({ id, type: 'OrderedCollectionPage', totalItems, orderedItems, partOf, prev, next }),
			renderLike: async (reaction: any) => ({ id: `${config.url}/likes/${reaction.id}`, type: 'Like' }),
			renderFollow: (follower: any, followee: any, requestId?: string) =>
				({ id: requestId ?? `${config.url}/follows/${follower.id}/${followee.id}`, type: 'Follow' }),
			renderEmoji: (emoji: any) => ({ id: `${config.url}/emojis/${emoji.name}`, type: 'Emoji', name: emoji.name }),
			addContext: (x: any) => ({ '@context': 'https://www.w3.org/ns/activitystreams', ...x }),
		};

		const service = new ActivityPubServerService(
			config as any,
			meta as any,
			{ findOneBy: findOneBy(() => users) } as any,
			{ findOneByOrFail: async () => ({ followersVisibility: 'public', followingVisibility: 'public' }) } as any,
			notesRepository as any,
			{ findOneBy: findOneBy(() => reactions) } as any,
			{ findOneBy: async (where: any) => where.name === 'testemoji' ? { name: 'testemoji', host: null, localOnly: false } : null } as any,
			{ find: async () => pinings } as any,
			{ findOneBy: findOneBy(() => followings), find: async () => [] } as any,
			{ findOneBy: findOneBy(() => followRequests) } as any,
			{ isSelfHost: () => false, isFederationAllowedHost: () => true } as any,
			{} as any,
			apRendererService as any,
			{} as any,
			{} as any,
			{ makePaginationQuery: (qb: any) => qb } as any,
			{} as any,
			new IdService(config as any),
		);

		fastify = Fastify();
		service.createServer(fastify, {}, () => {});
		await fastify.ready();
	});

	afterEach(async () => {
		await fastify.close();
	});

	async function getAp(url: string) {
		return await fastify.inject({
			method: 'GET',
			url,
			headers: { accept: 'application/activity+json' },
		});
	}

	test('公開ノートは取得でき、Vary: Accept が付く', async () => {
		const user = makeUser('alice');
		users.push(user);
		notes.push(makeNote(user, 'hello', Date.now()));

		const res = await getAp(`/notes/${noteByText('hello').id}`);

		expect(res.statusCode).toBe(200);
		expect(res.json().content).toBe('hello');
		expect(res.headers.vary).toBe('Accept');
	});

	test('時間条件で非表示になるノートは取得できない', async () => {
		const threshold = Math.floor(Date.now() / 1000) + 3600;
		const hidden = makeUser('alice', { makeNotesHiddenBefore: threshold });
		const followersOnly = makeUser('bob', { makeNotesFollowersOnlyBefore: threshold });
		users.push(hidden, followersOnly);
		notes.push(makeNote(hidden, 'hidden', Date.now()));
		notes.push(makeNote(followersOnly, 'followers-only', Date.now()));

		expect((await getAp(`/notes/${noteByText('hidden').id}`)).statusCode).toBe(404);
		expect((await getAp(`/notes/${noteByText('hidden').id}/activity`)).statusCode).toBe(404);
		expect((await getAp(`/notes/${noteByText('followers-only').id}`)).statusCode).toBe(404);
	});

	test('ログイン必須の著者のノートは取得できない', async () => {
		const user = makeUser('alice', { requireSigninToViewContents: true });
		users.push(user);
		notes.push(makeNote(user, 'members', Date.now()));

		expect((await getAp(`/notes/${noteByText('members').id}`)).statusCode).toBe(404);
	});

	test('outbox は時間条件で非表示になるノートを含まない', async () => {
		const now = Date.now();
		const user = makeUser('alice', { makeNotesHiddenBefore: Math.floor((now - 86400000) / 1000) });
		users.push(user);
		const oldNote = makeNote(user, 'old', now - 2 * 86400000);
		const newNote = makeNote(user, 'new', now);
		notes.push(oldNote, newNote);
		outboxNotes = [newNote, oldNote];

		const res = await getAp(`/users/${user.id}/outbox?page=true`);

		expect(res.statusCode).toBe(200);
		expect(res.headers.vary).toBe('Accept');
		const body = res.json();
		expect(body.totalItems).toBe(1);
		expect(body.orderedItems).toHaveLength(1);
		expect(body.orderedItems[0].object.content).toBe('new');
	});

	test('時間条件の境界が極端でも outbox は壊れない', async () => {
		const now = Date.now();

		// 相対指定が大きすぎて境界が起点以前になる場合は制限なし
		const unrestricted = makeUser('alice', { makeNotesHiddenBefore: -10_000_000_000 });
		users.push(unrestricted);
		const note = makeNote(unrestricted, 'hello', now);
		notes.push(note);
		outboxNotes = [note];

		const res = await getAp(`/users/${unrestricted.id}/outbox?page=true`);
		expect(res.statusCode).toBe(200);
		expect(res.json().totalItems).toBe(1);
		expect(res.json().orderedItems).toHaveLength(1);

		// 境界が未来なら全件非表示で、件数も0になる
		const hidden = makeUser('bob', { makeNotesHiddenBefore: Math.floor(now / 1000) + 86400 });
		users.push(hidden);
		const hiddenNote = makeNote(hidden, 'hidden', now);
		notes.push(hiddenNote);
		outboxNotes = [hiddenNote];

		const res2 = await getAp(`/users/${hidden.id}/outbox?page=true`);
		expect(res2.statusCode).toBe(200);
		expect(res2.json().totalItems).toBe(0);
		expect(res2.json().orderedItems).toHaveLength(0);
	});

	test('ログイン必須の著者の outbox は空になる', async () => {
		const user = makeUser('alice', { requireSigninToViewContents: true });
		users.push(user);
		const note = makeNote(user, 'members', Date.now());
		notes.push(note);
		outboxNotes = [note];

		const res = await getAp(`/users/${user.id}/outbox?page=true`);

		expect(res.statusCode).toBe(200);
		expect(res.json().totalItems).toBe(0);
		expect(res.json().orderedItems).toHaveLength(0);
	});

	test('featured は時間条件で非表示になるノートを含まない', async () => {
		const now = Date.now();
		const user = makeUser('alice', { makeNotesHiddenBefore: Math.floor((now - 86400000) / 1000) });
		users.push(user);
		const oldNote = makeNote(user, 'old', now - 2 * 86400000);
		const newNote = makeNote(user, 'new', now);
		notes.push(oldNote, newNote);
		pinings = [{ noteId: newNote.id }, { noteId: oldNote.id }];

		const res = await getAp(`/users/${user.id}/collections/featured`);

		expect(res.statusCode).toBe(200);
		expect(res.headers.vary).toBe('Accept');
		expect(res.headers['cache-control']).toContain('public');
		const body = res.json();
		expect(body.totalItems).toBe(1);
		expect(body.orderedItems[0].content).toBe('new');
	});

	test('絵文字の公開応答に Vary: Accept が付く', async () => {
		const res = await fastify.inject({
			method: 'GET',
			url: '/emojis/testemoji',
			headers: { accept: 'application/ld+json; profile="https://www.w3.org/ns/activitystreams"' },
		});

		expect(res.statusCode).toBe(200);
		expect(res.headers['cache-control']).toContain('public');
		expect(res.headers.vary).toBe('Accept');
	});

	test('凍結されたユーザーの Like は取得できない', async () => {
		const author = makeUser('alice');
		const suspended = makeUser('dave', { isSuspended: true });
		users.push(author, suspended);
		const note = makeNote(author, 'hello', Date.now());
		notes.push(note);
		reactions.push({ id: genAidx(Date.now()), userId: suspended.id, noteId: note.id, reaction: '👍' });
		reactions.push({ id: genAidx(Date.now() + 1), userId: author.id, noteId: note.id, reaction: '👍' });

		expect((await getAp(`/likes/${reactions[0].id}`)).statusCode).toBe(404);
		expect((await getAp(`/likes/${reactions[1].id}`)).statusCode).toBe(200);
	});

	test('ugcVisibilityForVisitor が none の場合は公開取得をすべて拒否する', async () => {
		meta.ugcVisibilityForVisitor = 'none';
		const user = makeUser('alice');
		users.push(user);
		const note = makeNote(user, 'hello', Date.now());
		notes.push(note);
		outboxNotes = [note];
		pinings = [{ noteId: note.id }];
		reactions.push({ id: genAidx(Date.now()), userId: user.id, noteId: note.id, reaction: '👍' });

		expect((await getAp(`/notes/${note.id}`)).statusCode).toBe(404);
		expect((await getAp(`/notes/${note.id}/activity`)).statusCode).toBe(404);
		expect((await getAp(`/users/${user.id}/collections/featured`)).json().orderedItems).toHaveLength(0);
		expect((await getAp(`/users/${user.id}/outbox?page=true`)).json().totalItems).toBe(0);
		expect((await getAp(`/users/${user.id}/outbox?page=true`)).json().orderedItems).toHaveLength(0);
		expect((await getAp(`/likes/${reactions[0].id}`)).statusCode).toBe(404);
	});

	test('ugcVisibilityForVisitor が local の場合はリモート著者のノートを拒否する', async () => {
		meta.ugcVisibilityForVisitor = 'local';
		const remote = makeUser('bob', { host: 'remote.test', uri: 'https://remote.test/users/bob' });
		const local = makeUser('alice');
		users.push(remote, local);
		const remoteNote = makeNote(remote, 'remote-note', Date.now(), { uri: 'https://remote.test/notes/1' });
		const localNote = makeNote(local, 'local-note', Date.now());
		notes.push(remoteNote, localNote);

		expect((await getAp(`/notes/${remoteNote.id}`)).statusCode).toBe(404);
		expect((await getAp(`/notes/${localNote.id}`)).statusCode).toBe(200);
	});

	test('削除されたユーザーのノート・アクター・Like・Follow は取得できない', async () => {
		const deleted = makeUser('deleted', { isDeleted: true });
		const active = makeUser('alice');
		const remote = makeUser('bob', { host: 'remote.test', uri: 'https://remote.test/users/bob' });
		users.push(deleted, active, remote);
		const deletedNote = makeNote(deleted, 'deleted-note', Date.now());
		const activeNote = makeNote(active, 'active-note', Date.now());
		notes.push(deletedNote, activeNote);
		reactions.push({ id: genAidx(Date.now()), userId: deleted.id, noteId: activeNote.id, reaction: '👍' });
		followings.push({ id: genAidx(Date.now()), followerId: deleted.id, followeeId: remote.id });

		expect((await getAp(`/notes/${deletedNote.id}`)).statusCode).toBe(404);
		expect((await getAp(`/notes/${deletedNote.id}/activity`)).statusCode).toBe(404);
		expect((await getAp(`/users/${deleted.id}`)).statusCode).toBe(404);
		expect((await getAp(`/@${deleted.username}`)).statusCode).toBe(404);
		expect((await getAp(`/users/${deleted.id}/outbox`)).statusCode).toBe(404);
		expect((await getAp(`/users/${deleted.id}/collections/featured`)).statusCode).toBe(404);
		expect((await getAp(`/likes/${reactions[0].id}`)).statusCode).toBe(404);
		expect((await getAp(`/follows/${deleted.id}/${remote.id}`)).statusCode).toBe(404);
	});

	test('存在しないフォロー関係の Follow は取得できない', async () => {
		const follower = makeUser('alice');
		const followee = makeUser('bob', { host: 'remote.test', uri: 'https://remote.test/users/bob' });
		users.push(follower, followee);

		expect((await getAp(`/follows/${follower.id}/${followee.id}`)).statusCode).toBe(404);

		followRequests.push({ id: genAidx(Date.now()), followerId: follower.id, followeeId: followee.id });
		expect((await getAp(`/follows/${follower.id}/${followee.id}`)).statusCode).toBe(200);

		followRequests = [];
		followings.push({ id: genAidx(Date.now()), followerId: follower.id, followeeId: followee.id });
		expect((await getAp(`/follows/${follower.id}/${followee.id}`)).statusCode).toBe(200);
	});
});
