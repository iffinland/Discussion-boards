import { act, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, test, vi } from 'vitest';

import {
  SUBTOPIC_PREFIX,
  TOPIC_DIRECTORY_IDENTIFIER,
  TOPIC_PREFIX,
  toPostIdentifier,
} from '../src/services/forum/forumIdentifiers';
import type { SubTopic, Topic } from '../src/types';
import {
  createFakeNode,
  makePost,
  makeSubTopic,
  makeTopic,
  missingFile,
  publishPost,
  publishRoles,
  publishSubTopic,
  publishThreadIndex,
  publishTopic,
  type FakeNode,
} from './fakeNode';
import { openForum, openThread } from './openForum';

vi.mock('qapp-core', () => ({
  useAuth: () => ({
    address: 'Qalice',
    name: 'alice',
    primaryName: 'alice',
    authenticateUser: async () => undefined,
  }),
  createAvatarLink: (name: string) => name,
}));

let node: FakeNode;
let topic: Topic;
let subTopic: SubTopic;

const wait = (durationMs: number) =>
  new Promise<void>((resolve) => {
    setTimeout(resolve, durationMs);
  });

beforeEach(() => {
  localStorage.clear();
  node = createFakeNode();
  (globalThis as { qortalRequest?: unknown }).qortalRequest = node.handle;
  publishRoles(node, 'sysop', {
    admins: ['Qadmin'],
    moderators: ['Qmoderator'],
  });
  topic = makeTopic('sysop');
  subTopic = makeSubTopic('bob', topic.id);
  publishTopic(node, 'sysop', topic);
  publishSubTopic(node, 'bob', subTopic);
});

describe('starting the forum', () => {
  test.each([
    [0, 0],
    [0, 400],
    [50, 400],
    [300, 400],
    [300, 0],
  ])(
    'finishes when names take %i ms and lists %i ms',
    async (namesMs, listMs) => {
      node.intercept = async ({ action, address }) => {
        if (action === 'GET_ACCOUNT_NAMES' && address === 'Qalice') {
          await wait(namesMs);
        }
        if (action === 'SEARCH_QDN_RESOURCES') {
          await wait(listMs);
        }
      };
      const forum = await openForum();
      await forum.untilReady();
      expect(forum.data.topics.map((item) => item.title)).toEqual(['General']);
      expect(forum.data.isAuthReady).toBe(true);
    }
  );

  test('Retry loads the forum again after an error', async () => {
    let isDown = true;
    node.intercept = ({ action }) =>
      isDown && action === 'SEARCH_QDN_RESOURCES'
        ? Promise.reject({ error: 1, message: 'node busy' })
        : undefined;
    const forum = await openForum();
    await waitFor(() => expect(forum.data.loadStatus).toBe('error'), {
      timeout: 15_000,
    });
    expect(forum.data.loadError).toContain('node busy');

    isDown = false;
    act(() => forum.actions.retryLoadData());
    await forum.untilReady();
    expect(forum.data.topics).toHaveLength(1);
  });

  test('a topic that is still downloading appears later by itself', async () => {
    const late = makeTopic('sysop', { title: 'Late', sortOrder: 1 });
    publishTopic(node, 'sysop', late);
    let isMissing = true;
    node.intercept = ({ action, identifier }) =>
      isMissing &&
      action === 'FETCH_QDN_RESOURCE' &&
      identifier === `${TOPIC_PREFIX}${late.id}`
        ? Promise.reject(missingFile())
        : undefined;
    const forum = await openForum();
    await forum.untilReady();
    expect(forum.data.pendingStructureCount).toBe(1);

    isMissing = false;
    await waitFor(() => expect(forum.data.topics).toHaveLength(2), {
      timeout: 8000,
    });
    expect(forum.data.pendingStructureCount).toBe(0);
  });
});

describe('slow documents', () => {
  test('one stuck document does not hold up the others', async () => {
    publishPost(node, 'bob', makePost('bob', subTopic.id, 'quick'));
    const stuck = makePost('carol', subTopic.id, 'stuck');
    publishPost(node, 'carol', stuck);
    let release = () => {};
    const isReleased = new Promise<void>((resolve) => {
      release = resolve;
    });
    node.intercept = ({ action, name }) =>
      action === 'FETCH_QDN_RESOURCE' && name === 'carol'
        ? isReleased.then(() => undefined)
        : undefined;
    const forum = await openThread(subTopic.id);
    expect(forum.contents()).toEqual(['quick']);
    expect(forum.data.threadStates[subTopic.id].pendingCount).toBe(1);

    release();
    await act(async () => {
      await wait(50);
      await forum.actions.loadThreadPosts(subTopic.id);
    });
    expect(forum.contents()).toEqual(['quick', 'stuck']);
  });
});

describe('who is trusted', () => {
  test('a topic index published by a member is ignored', async () => {
    const updatedAt = Date.now() + 1e12;
    node.publish('mallory', TOPIC_DIRECTORY_IDENTIFIER, {
      version: 1,
      type: 'topic-directory-index',
      updatedAt,
      snapshot: {
        updatedAt,
        topics: [{ ...topic, topicId: topic.id, title: 'Hijacked' }],
        subTopics: [],
      },
    });
    const forum = await openForum();
    await forum.untilReady();
    expect(forum.data.topics.map((item) => item.title)).toEqual(['General']);
    expect(forum.data.subTopics).toHaveLength(1);
  });

  test('a member can neither create nor change a main topic', async () => {
    publishTopic(node, 'mallory', makeTopic('mallory', { title: 'Mine' }));
    publishTopic(node, 'mallory', { ...topic, title: 'Changed' });
    const forum = await openForum();
    await forum.untilReady();
    expect(forum.data.topics.map((item) => item.title)).toEqual(['General']);
  });

  test('posts under the name of someone else are not shown', async () => {
    const post = makePost('bob', subTopic.id, 'original');
    publishPost(node, 'bob', post);
    publishPost(node, 'mallory', { ...post, content: 'changed' });
    publishPost(
      node,
      'mallory',
      makePost('bob', subTopic.id, 'never written by bob')
    );
    publishThreadIndex(node, 'mallory', subTopic.id, [
      makePost('bob', subTopic.id, 'only in an index'),
    ]);
    const forum = await openThread(subTopic.id);
    expect(forum.contents()).toEqual(['original']);
    expect(forum.data.posts[0].authorUserId).toBe('bob');
  });

  test('the stated author and date are replaced by the published ones', async () => {
    publishPost(
      node,
      'mallory',
      makePost('mallory', subTopic.id, 'hello', {
        authorUserId: 'sysop',
        createdAt: '2001-01-01T00:00:00.000Z',
      })
    );
    const forum = await openThread(subTopic.id);
    expect(forum.data.posts[0].authorUserId).toBe('mallory');
    expect(forum.data.posts[0].createdAt > '2020').toBe(true);
  });

  test('deleting needs the author or an admin', async () => {
    const kept = makePost('bob', subTopic.id, 'kept');
    const byAdmin = makePost('bob', subTopic.id, 'removed by admin');
    const byAuthor = makePost('bob', subTopic.id, 'removed by author');
    [kept, byAdmin, byAuthor].forEach((post) => publishPost(node, 'bob', post));
    publishPost(node, 'mallory', kept, 'deleted');
    publishPost(node, 'mona', kept, 'deleted');
    publishPost(node, 'adam', byAdmin, 'deleted');
    publishPost(node, 'bob', byAuthor, 'deleted');
    const forum = await openThread(subTopic.id);
    expect(forum.contents()).toEqual(['kept']);
  });

  test.each([
    ['mallory', { status: 'open', visibility: 'visible', isPinned: false }],
    ['bob', { status: 'open', visibility: 'visible', isPinned: false }],
    ['mona', { status: 'locked', visibility: 'visible', isPinned: false }],
    ['adam', { status: 'locked', visibility: 'hidden', isPinned: true }],
  ])('a sub-topic moderated by %s', async (name, expected) => {
    publishSubTopic(node, name, {
      ...subTopic,
      status: 'locked',
      visibility: 'hidden',
      isPinned: true,
    });
    const forum = await openForum();
    await forum.untilReady();
    expect(forum.data.subTopics[0]).toMatchObject({
      ...expected,
      authorUserId: 'bob',
    });
  });

  test('a copy counts only for the like of its publisher', async () => {
    const post = makePost('bob', subTopic.id, 'nice');
    publishPost(node, 'bob', post);
    publishPost(node, 'carol', {
      ...post,
      likes: 1,
      likedByAddresses: ['addr:qcarol'],
    });
    publishPost(node, 'mallory', {
      ...post,
      likes: 99,
      likedByAddresses: ['addr:qalice', 'user:adam'],
    });
    const forum = await openThread(subTopic.id);
    expect(forum.data.posts[0].likedByAddresses).toEqual(['addr:qcarol']);
    expect(forum.data.posts[0].likes).toBe(1);
  });
});

describe('documents of earlier versions', () => {
  test('a post without the later fields is shown', async () => {
    const { id, createdAt } = makePost('bob', subTopic.id, 'early');
    node.publish('bob', toPostIdentifier(subTopic.id, id), {
      version: 1,
      type: 'post',
      status: 'active',
      updatedAt: 1,
      post: {
        id,
        subTopicId: subTopic.id,
        authorUserId: 'bob',
        content: 'early',
        createdAt,
        likes: 0,
      },
    });
    const forum = await openThread(subTopic.id);
    expect(forum.contents()).toEqual(['early']);
    expect(forum.data.posts[0].parentPostId).toBeNull();
  });

  test('a like saved only in the index of its giver is kept', async () => {
    const post = makePost('bob', subTopic.id, 'nice');
    publishPost(node, 'bob', post);
    publishThreadIndex(node, 'carol', subTopic.id, [
      { ...post, likedByAddresses: ['addr:qcarol', 'addr:qalice'] },
    ]);
    const forum = await openThread(subTopic.id);
    expect(forum.data.posts[0].likedByAddresses).toEqual(['addr:qcarol']);
  });

  test('only the creator can withdraw an item with a marker', async () => {
    const marker = { deleted: true, qassets: { tombstone: true } };
    const post = makePost('bob', subTopic.id, 'post');
    const identifier = toPostIdentifier(subTopic.id, post.id);
    publishPost(node, 'bob', post);
    node.publish('mallory', identifier, marker);
    node.publish('adam', `${SUBTOPIC_PREFIX}${subTopic.id}`, marker);
    const before = await openThread(subTopic.id);
    expect(before.contents()).toEqual(['post']);
    before.close();

    node.publish('bob', identifier, marker);
    const after = await openThread(subTopic.id);
    expect(after.contents()).toEqual([]);
  });
});
