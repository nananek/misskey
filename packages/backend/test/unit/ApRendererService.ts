/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { describe, expect, test } from 'vitest';
import { ApRendererService } from '@/core/activitypub/ApRendererService.js';
import { IdService } from '@/core/IdService.js';
import { genAidx } from '@/misc/id/aidx.js';

const config = {
	url: 'https://misskey.test',
	host: 'misskey.test',
	id: 'aidx',
};

function makeUser(overrides: Record<string, any> = {}) {
	return {
		id: genAidx(Date.now()),
		host: null,
		isSuspended: false,
		isDeleted: false,
		requireSigninToViewContents: false,
		makeNotesHiddenBefore: null,
		makeNotesFollowersOnlyBefore: null,
		...overrides,
	};
}

function makeNote(user: any, text: string, overrides: Record<string, any> = {}) {
	return {
		id: genAidx(Date.now()),
		userId: user.id,
		userHost: null,
		text,
		cw: null,
		visibility: 'public',
		localOnly: false,
		uri: null,
		replyId: null,
		renoteId: null,
		mentions: [],
		mentionedRemoteUsers: '[]',
		tags: [],
		fileIds: [],
		emojis: [],
		hasPoll: false,
		...overrides,
	};
}

function createRenderer(parent: any, parentAuthor: any, meta: Record<string, any> = {}) {
	return new ApRendererService(
		config as any,
		{ ugcVisibilityForVisitor: 'all', ...meta } as any,
		{ findOneBy: async () => parentAuthor } as any,
		{} as any,
		{ findOneBy: async () => parent } as any,
		{ findBy: async () => [] } as any,
		{ findOneBy: async () => null } as any,
		{ localEmojisCache: { fetch: async () => new Map() } } as any,
		{ genLocalUserUri: (id: string) => `${config.url}/users/${id}` } as any,
		{} as any,
		{} as any,
		{} as any,
		{ getNoteHtml: (note: any) => ({ content: `<p>${note.text}</p>`, noMisskeyContent: false }) } as any,
		{} as any,
		new IdService(config as any),
		{ isUriLocal: () => true } as any,
	);
}

describe('ApRendererService renderNote inReplyTo', () => {
	test('公開できる親ノートは埋め込む', async () => {
		const parentAuthor = makeUser();
		const parent = makeNote(parentAuthor, 'parent');
		const childAuthor = makeUser();
		const child = makeNote(childAuthor, 'child', { replyId: parent.id });

		const rendered = await createRenderer(parent, parentAuthor).renderNote(child as any);

		expect(rendered.inReplyTo).toMatchObject({ content: '<p>parent</p>' });
	});

	test('凍結された著者の親ノートは URL だけにする', async () => {
		const parentAuthor = makeUser({ isSuspended: true });
		const parent = makeNote(parentAuthor, 'parent');
		const childAuthor = makeUser();
		const child = makeNote(childAuthor, 'child', { replyId: parent.id });

		const rendered = await createRenderer(parent, parentAuthor).renderNote(child as any);

		expect(rendered.inReplyTo).toBe(`${config.url}/notes/${parent.id}`);
	});

	test('公開範囲が限定された親ノートは URL だけにする', async () => {
		const parentAuthor = makeUser();
		const parent = makeNote(parentAuthor, 'parent', { visibility: 'followers' });
		const childAuthor = makeUser();
		const child = makeNote(childAuthor, 'child', { replyId: parent.id });

		const rendered = await createRenderer(parent, parentAuthor).renderNote(child as any);

		expect(rendered.inReplyTo).toBe(`${config.url}/notes/${parent.id}`);
	});

	test('ログイン必須の著者の親ノートは URL だけにする', async () => {
		const parentAuthor = makeUser({ requireSigninToViewContents: true });
		const parent = makeNote(parentAuthor, 'parent');
		const childAuthor = makeUser();
		const child = makeNote(childAuthor, 'child', { replyId: parent.id });

		const rendered = await createRenderer(parent, parentAuthor).renderNote(child as any);

		expect(rendered.inReplyTo).toBe(`${config.url}/notes/${parent.id}`);
	});

	test('削除された著者の親ノートは URL だけにする', async () => {
		const parentAuthor = makeUser({ isDeleted: true });
		const parent = makeNote(parentAuthor, 'parent');
		const childAuthor = makeUser();
		const child = makeNote(childAuthor, 'child', { replyId: parent.id });

		const rendered = await createRenderer(parent, parentAuthor).renderNote(child as any);

		expect(rendered.inReplyTo).toBe(`${config.url}/notes/${parent.id}`);
	});

	test('visitor 公開ポリシーで非表示になる親ノートは URL だけにする', async () => {
		const parentAuthor = makeUser();
		const parent = makeNote(parentAuthor, 'parent', { userHost: 'remote.example' });
		const childAuthor = makeUser();
		const child = makeNote(childAuthor, 'child', { replyId: parent.id });

		const hidden = await createRenderer(parent, parentAuthor, { ugcVisibilityForVisitor: 'none' }).renderNote(child as any);
		expect(hidden.inReplyTo).toBe(`${config.url}/notes/${parent.id}`);

		const localHidden = await createRenderer(parent, parentAuthor, { ugcVisibilityForVisitor: 'local' }).renderNote(child as any);
		expect(localHidden.inReplyTo).toBe(`${config.url}/notes/${parent.id}`);
	});
});
