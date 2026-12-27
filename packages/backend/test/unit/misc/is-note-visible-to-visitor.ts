/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { describe, expect, test } from 'vitest';
import { isNoteVisibleToVisitor } from '@/misc/is-note-visible-to-visitor.js';

describe('misc:is-note-visible-to-visitor', () => {
	const createdAt = new Date('2026-01-01T00:00:00Z');
	const author = {
		isSuspended: false,
		isDeleted: false,
		requireSigninToViewContents: false,
		makeNotesHiddenBefore: null,
		makeNotesFollowersOnlyBefore: null,
	};
	const note = { visibility: 'public' as const, localOnly: false, userHost: null };

	test('公開ノートは閲覧者に見せられる', () => {
		expect(isNoteVisibleToVisitor(note, author, createdAt)).toBe(true);
		expect(isNoteVisibleToVisitor({ ...note, visibility: 'home' }, author, createdAt)).toBe(true);
	});

	test('公開範囲が限定されたノートと localOnly は見せられない', () => {
		expect(isNoteVisibleToVisitor({ ...note, visibility: 'followers' }, author, createdAt)).toBe(false);
		expect(isNoteVisibleToVisitor({ ...note, visibility: 'specified' }, author, createdAt)).toBe(false);
		expect(isNoteVisibleToVisitor({ ...note, localOnly: true }, author, createdAt)).toBe(false);
	});

	test('凍結された著者とログイン必須の著者のノートは見せられない', () => {
		expect(isNoteVisibleToVisitor(note, { ...author, isSuspended: true }, createdAt)).toBe(false);
		expect(isNoteVisibleToVisitor(note, { ...author, requireSigninToViewContents: true }, createdAt)).toBe(false);
	});

	test('削除された著者のノートは見せられない', () => {
		expect(isNoteVisibleToVisitor(note, { ...author, isDeleted: true }, createdAt)).toBe(false);
	});

	test('サイト全体の公開ポリシーに従う', () => {
		expect(isNoteVisibleToVisitor(note, author, createdAt, 'none')).toBe(false);
		expect(isNoteVisibleToVisitor(note, author, createdAt, 'local')).toBe(true);
		expect(isNoteVisibleToVisitor({ ...note, userHost: 'remote.example' }, author, createdAt, 'local')).toBe(false);
		expect(isNoteVisibleToVisitor({ ...note, userHost: 'remote.example' }, author, createdAt, 'all')).toBe(true);
	});

	test('時間条件で非表示になるノートは見せられない', () => {
		const afterCreatedAt = Math.floor(createdAt.getTime() / 1000) + 1;
		expect(isNoteVisibleToVisitor(note, { ...author, makeNotesHiddenBefore: afterCreatedAt }, createdAt)).toBe(false);
		expect(isNoteVisibleToVisitor(note, { ...author, makeNotesFollowersOnlyBefore: afterCreatedAt }, createdAt)).toBe(false);
	});

	test('時間条件の境界より新しいノートは見せられる', () => {
		const beforeCreatedAt = Math.floor(createdAt.getTime() / 1000) - 1;
		expect(isNoteVisibleToVisitor(note, { ...author, makeNotesHiddenBefore: beforeCreatedAt }, createdAt)).toBe(true);
		expect(isNoteVisibleToVisitor(note, { ...author, makeNotesFollowersOnlyBefore: beforeCreatedAt }, createdAt)).toBe(true);
	});
});
