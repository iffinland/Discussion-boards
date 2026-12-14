import { beforeEach, describe, expect, test, vi } from 'vitest';

import { LEGACY_COPIES_UNTIL } from '../src/services/forum/forumActions';
import {
  resolvePost,
  type ReadRecord,
} from '../src/services/forum/forumResolver';
import type { PostPoll, SubTopic } from '../src/types';
import {
  createFakeNode,
  makePost,
  makeSubTopic,
  makeTopic,
  publishActivity,
  publishModeration,
  publishPost,
  publishRole,
  publishRoles,
  publishSubTopic,
  publishTopic,
  publishVote,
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
let subTopic: SubTopic;

beforeEach(() => {
  localStorage.clear();
  node = createFakeNode();
  Object.assign(node.owners, { sara: 'Qsara', 'bob two': 'Qbob' });
  (globalThis as { qortalRequest?: unknown }).qortalRequest = node.handle;
  publishRoles(node, 'sysop', {
    sysOps: ['Qsara'],
    admins: ['Qadmin'],
    moderators: ['Qmoderator'],
  });
  const topic = makeTopic('sysop');
  subTopic = makeSubTopic('bob', topic.id);
  publishTopic(node, 'sysop', topic);
  publishSubTopic(node, 'bob', subTopic);
});

describe('likes and tips', () => {
  test('a person is counted once, in the old and the new form together', async () => {
    const post = makePost('carol', subTopic.id, 'nice');
    publishPost(node, 'carol', post);
    publishPost(node, 'bob', { ...post, likedByAddresses: ['addr:qbob'] });
    publishActivity(node, 'bob', subTopic.id, { likes: [post.id, post.id] });
    publishActivity(node, 'bob two', subTopic.id, { likes: [post.id] });
    publishActivity(node, 'mallory', subTopic.id, { likes: [post.id] });
    const forum = await openThread(subTopic.id);
    expect(forum.post(post.id)?.likedByAddresses.sort()).toEqual([
      'addr:qbob',
      'addr:qmallory',
    ]);
  });

  test('only real payments to the author count as tips', async () => {
    const post = makePost('bob', subTopic.id, 'helpful');
    publishPost(node, 'bob', post);
    node.payments.push(
      { signature: 'good', creatorAddress: 'Qcarol', recipient: 'Qbob' },
      { signature: 'elsewhere', creatorAddress: 'Qmallory', recipient: 'Qsara' }
    );
    publishActivity(node, 'carol', subTopic.id, {
      tips: [
        { postId: post.id, signature: 'good' },
        { postId: post.id, signature: 'good' },
      ],
    });
    publishActivity(node, 'mallory', subTopic.id, {
      tips: ['good', 'elsewhere', 'invented'].map((signature) => ({
        postId: post.id,
        signature,
      })),
    });
    const forum = await openThread(subTopic.id);
    expect(forum.post(post.id)?.tips).toBe(1);
  });
});

describe('polls', () => {
  const makePoll = (change: Partial<PostPoll> = {}): PostPoll => ({
    id: 'poll',
    question: 'Agree?',
    description: '',
    mode: 'single',
    options: [
      { id: 'yes', label: 'Yes' },
      { id: 'no', label: 'No' },
    ],
    votes: [],
    closesAt: null,
    closedAt: null,
    closedByUserId: null,
    ...change,
  });

  test('one wallet has one vote and cannot add options', async () => {
    const post = makePost('carol', subTopic.id, 'vote', { poll: makePoll() });
    publishPost(node, 'carol', post);
    publishVote(node, 'bob', post.id, ['yes']);
    publishVote(node, 'bob two', post.id, ['no', 'yes']);
    publishVote(node, 'mallory', post.id, ['invented']);
    const forum = await openThread(subTopic.id);
    expect(forum.post(post.id)?.poll?.votes).toMatchObject([
      { voterId: 'Qbob', optionIds: ['no'] },
    ]);
  });

  test('a vote after the end of the poll does not count', async () => {
    const post = makePost('carol', subTopic.id, 'vote', { poll: makePoll() });
    publishPost(node, 'carol', post);
    publishVote(node, 'bob', post.id, ['yes']);
    // The fake node is an hour behind, so this moment is after the first vote.
    const closedAt = Date.now() - 60 * 60 * 1000 + 8500;
    publishModeration(
      node,
      'mona',
      subTopic.id,
      { posts: { [post.id]: { pollClosed: true } } },
      closedAt
    );
    publishVote(node, 'mallory', post.id, ['no']);
    const forum = await openThread(subTopic.id);
    const poll = forum.post(post.id)?.poll;
    expect(poll?.closedByUserId).toBe('mona');
    expect(poll?.votes.map((vote) => vote.voterId)).toEqual(['Qbob']);
  });
});

describe('moderation', () => {
  test('decisions by people without the role are ignored', async () => {
    const post = makePost('bob', subTopic.id, 'kept');
    publishPost(node, 'bob', post);
    const all = {
      thread: { locked: true, hidden: true, pinned: true },
      posts: { [post.id]: { removed: true, pinned: true } },
    };
    publishModeration(node, 'mallory', subTopic.id, all);
    publishModeration(node, 'bob', subTopic.id, all);
    const byMembers = await openThread(subTopic.id);
    expect(byMembers.data.subTopics[0]).toMatchObject({
      status: 'open',
      visibility: 'visible',
      isPinned: false,
    });
    expect(byMembers.post(post.id)?.isPinned).toBe(false);
    byMembers.close();

    publishModeration(node, 'mona', subTopic.id, all);
    const byModerator = await openThread(subTopic.id);
    expect(byModerator.data.subTopics[0]).toMatchObject({
      status: 'locked',
      visibility: 'visible',
      isPinned: false,
    });
    expect(byModerator.post(post.id)?.isPinned).toBe(true);
    byModerator.close();

    publishModeration(node, 'adam', subTopic.id, all);
    const byAdmin = await openThread(subTopic.id);
    expect(byAdmin.data.subTopics[0]).toMatchObject({
      status: 'locked',
      visibility: 'hidden',
      isPinned: true,
    });
    expect(byAdmin.contents()).toEqual([]);
  });

  test('the newest decision counts, and a future time gives no advantage', async () => {
    publishModeration(
      node,
      'mona',
      subTopic.id,
      { thread: { locked: true } },
      Date.now() + 1e12
    );
    publishModeration(node, 'adam', subTopic.id, { thread: { locked: false } });
    const forum = await openForum();
    await forum.untilReady();
    expect(forum.data.subTopics[0].status).toBe('open');
  });

  test('a decision replaces the state in an older copy of the sub-topic', async () => {
    publishSubTopic(node, 'adam', {
      ...subTopic,
      title: 'Better title',
      isPinned: true,
      status: 'locked',
    });
    publishModeration(node, 'sysop', subTopic.id, {
      thread: { locked: false },
    });
    const forum = await openForum();
    await forum.untilReady();
    expect(forum.data.subTopics[0]).toMatchObject({
      title: 'Better title',
      isPinned: true,
      status: 'open',
    });
  });
});

describe('role decisions', () => {
  const load = async () => {
    const forum = await openForum();
    await forum.untilReady();
    const { sysOps, admins, moderators } = forum.data.roleRegistry;
    return {
      sysOps: [...sysOps].sort(),
      admins: [...admins].sort(),
      moderators: [...moderators].sort(),
    };
  };

  test('each role can only give the roles below it', async () => {
    publishRole(node, 'mallory', 'Qmallory', 'SuperAdmin');
    publishRole(node, 'mona', 'Qmallory', 'Moderator');
    publishRole(node, 'adam', 'Qmallory', 'Admin');
    publishRole(node, 'adam', 'Qadmin', 'SuperAdmin');
    publishRole(node, 'adam', 'Qmoderator', 'Admin');
    publishRole(node, 'adam', 'Qsara', 'Member');
    publishRole(node, 'sara', 'Qbob', 'SuperAdmin');
    publishRole(node, 'sara', 'Qcarol', 'Admin');
    publishRole(node, 'adam', 'Qalice', 'Moderator');
    expect(await load()).toEqual({
      sysOps: ['Qsara'],
      admins: ['Qadmin', 'Qcarol'],
      moderators: ['Qalice', 'Qmoderator'],
    });
  });

  test('appointments end together with the role of the person who made them', async () => {
    publishRole(node, 'adam', 'Qalice', 'Moderator');
    publishRole(node, 'sara', 'Qadmin', 'Member');
    expect(await load()).toEqual({
      sysOps: ['Qsara'],
      admins: [],
      moderators: ['Qmoderator'],
    });
  });

  test('the newest decision counts', async () => {
    publishRole(node, 'sara', 'Qbob', 'Admin');
    publishRole(node, 'sysop', 'Qbob', 'Member');
    publishRole(node, 'sysop', 'Qsara', 'Moderator');
    expect(await load()).toEqual({
      sysOps: [],
      admins: ['Qadmin'],
      moderators: ['Qmoderator', 'Qsara'],
    });
  });
});

test('old copies published after the end date are ignored', async () => {
  const post = makePost('bob', subTopic.id, 'text');
  const copy = { ...post, likedByAddresses: ['addr:qcarol'], tips: 1 };
  const at = (name: string, publishedAt: number) => ({
    name,
    identifier: `qdbm-post-${post.id}`,
    createdAt: publishedAt,
    publishedAt,
    version: name,
  });
  const read: ReadRecord = async ({ name }) => ({
    state: 'ready',
    data: {
      version: 1,
      type: 'post',
      status: 'active',
      updatedAt: 1,
      post: name === 'bob' ? post : copy,
    },
  });
  const resolve = (time: number) =>
    resolvePost(
      post.id,
      [at('bob', 1), at('carol', time)],
      {},
      read,
      async (name) => node.owners[name]
    );
  const before = await resolve(LEGACY_COPIES_UNTIL - 1);
  const after = await resolve(LEGACY_COPIES_UNTIL);
  expect([before.item?.likes, before.item?.tips]).toEqual([1, 1]);
  expect([after.item?.likes, after.item?.tips]).toEqual([0, 0]);
});
