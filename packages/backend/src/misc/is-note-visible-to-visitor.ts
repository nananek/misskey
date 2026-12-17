/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import type { MiNote } from '@/models/Note.js';
import type { MiUser } from '@/models/User.js';
import { shouldHideNoteByTime } from './should-hide-note-by-time.js';

/**
 * 認証情報を持たない閲覧者に対してノート本文を公開してよいかどうかを判定する。
 * ActivityPub の公開取得のように閲覧者を特定できない経路で使う。
 * 判定は NoteEntityService.shouldHideNote の未認証時の条件に、
 * 公開範囲・localOnly・著者の凍結を合わせたもの。
 */
export function isNoteVisibleToVisitor(
	note: Pick<MiNote, 'visibility' | 'localOnly'>,
	author: Pick<MiUser, 'isSuspended' | 'requireSigninToViewContents' | 'makeNotesHiddenBefore' | 'makeNotesFollowersOnlyBefore'>,
	createdAt: Date,
): boolean {
	if (note.localOnly) return false;
	if (note.visibility !== 'public' && note.visibility !== 'home') return false;
	if (author.isSuspended) return false;
	if (author.requireSigninToViewContents) return false;
	if (shouldHideNoteByTime(author.makeNotesHiddenBefore, createdAt)) return false;
	if (shouldHideNoteByTime(author.makeNotesFollowersOnlyBefore, createdAt)) return false;
	return true;
}
