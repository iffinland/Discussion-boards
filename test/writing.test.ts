import { beforeEach, describe, expect, test, vi } from 'vitest';

import {
  ROLE_REGISTRY_IDENTIFIER,
  THREAD_INDEX_PREFIX,
  toPostIdentifier,
} from '../src/services/forum/forumIdentifiers';
import type { PostPoll, SubTopic, Topic } from '../src/types';
import {
  createFakeNode,
  makePost,
  makeSubTopic,
  makeTopic,
  missingFile,
  publishPost,
  publishRoles,
  publishSubTopic,
  publishTopic,
  type FakeNode,
  type PublishedResource,
} from './fakeNode';
import { openForum, openThread, perform } from './openForum';

const auth = vi.hoisted(() => ({
  address: '',
  name: null as string | null,
  primaryName: null as string | null,
  authenticateUser: async () => undefined,
}));
vi.mock('qapp-core', () => ({
  useAuth: () => auth,
  createAvatarLink: (name: string) => name,
}));

const PUBLISH = 'PUBLISH_MULTIPLE_QDN_RESOURCES';
let node: FakeNode;
let topic: Topic;
let subTopic: SubTopic;

const signIn = (name: string | null, address: string) => {
  Object.assign(auth, { name, primaryName: name, address });
};

const threadIndexOf = (name: string) =>
  node.find(name, `${THREAD_INDEX_PREFIX}${subTopic.id}`) as
    | { snapshot: { posts: unknown[] } }
    | undefined;

beforeEach(() => {
  localStorage.clear();
  node = createFakeNode();
  (globalThis as { qortalRequest?: unknown }).qortalRequest = node.handle;
  signIn('alice', 'Qalice');
  publishRoles(node, 'sysop', {
    admins: ['Qadmin'],
    moderators: ['Qmoderator'],
  });
  topic = makeTopic('sysop');
  subTopic = makeSubTopic('bob', topic.id);
  publishTopic(node, 'sysop', topic);
  publishSubTopic(node, 'bob', subTopic);
});

describe('posts', () => {
  test('posts written meanwhile by others stay in the index and on screen', async () => {
    publishPost(node, 'bob', makePost('bob', subTopic.id, 'first'));
    const forum = await openThread(subTopic.id);
    publishPost(node, 'carol', makePost('carol', subTopic.id, 'second'));
    const result = await perform(() =>
      forum.actions.createPost({ subTopicId: subTopic.id, content: 'third' })
    );
    expect(result).toEqual({ ok: true });
    expect(forum.contents()).toEqual(['first', 'second', 'third']);
    expect(threadIndexOf('alice')?.snapshot.posts).toHaveLength(3);
  });

  test('an unreadable post does not block writing, but no index is written', async () => {
    publishPost(node, 'bob', makePost('bob', subTopic.id, 'missing'));
    node.intercept = ({ action, name }) =>
      action === 'FETCH_QDN_RESOURCE' && name === 'bob'
        ? Promise.reject(missingFile())
        : undefined;
    publishSubTopic(node, 'adam', subTopic);
    const forum = await openThread(subTopic.id);
    expect(forum.data.threadStates[subTopic.id]).toMatchObject({
      isLoaded: true,
      pendingCount: 1,
    });

    const result = await perform(() =>
      forum.actions.createPost({ subTopicId: subTopic.id, content: 'hi' })
    );
    expect(result.ok).toBe(true);
    expect(forum.contents()).toEqual(['hi']);
    expect(threadIndexOf('alice')).toBeUndefined();
  });

  test('a thread that cannot be listed cannot be written to', async () => {
    const forum = await openForum();
    await forum.untilReady();
    const threadPrefix = toPostIdentifier(subTopic.id, '');
    node.intercept = ({ action, identifier }) =>
      action === 'SEARCH_QDN_RESOURCES' && identifier === threadPrefix
        ? Promise.reject({ error: 1, message: 'node busy' })
        : undefined;
    const loaded = await perform(() =>
      forum.actions.loadThreadPosts(subTopic.id)
    );
    const created = await perform(() =>
      forum.actions.createPost({ subTopicId: subTopic.id, content: 'hi' })
    );
    expect([loaded.ok, created.ok]).toEqual([false, false]);
    expect(node.count(PUBLISH)).toBe(0);
  });

  test('a new post stays visible until the node lists it', async () => {
    node.intercept = ({ action, resources }) =>
      action === PUBLISH
        ? (resources as unknown[]).map(() => ({ signature: 'ok' }))
        : undefined;
    const before = await openThread(subTopic.id);
    await perform(() =>
      before.actions.createPost({ subTopicId: subTopic.id, content: 'fresh' })
    );
    expect(before.contents()).toEqual(['fresh']);
    before.close();

    const after = await openThread(subTopic.id);
    expect(after.contents()).toEqual(['fresh']);
  });

  test('a deleted post stays deleted and its text is gone', async () => {
    const post = makePost('alice', subTopic.id, 'oops');
    publishPost(node, 'alice', post);
    const before = await openThread(subTopic.id);
    const result = await perform(() =>
      before.actions.deletePost({ postId: post.id })
    );
    expect(result.ok).toBe(true);
    expect(before.contents()).toEqual([]);
    expect(
      JSON.stringify(node.find('alice', toPostIdentifier(subTopic.id, post.id)))
    ).not.toContain('oops');
    before.close();

    localStorage.clear();
    const after = await openThread(subTopic.id);
    expect(after.contents()).toEqual([]);
  });

  test('a post cannot be edited or deleted by another member', async () => {
    const post = makePost('bob', subTopic.id, 'by bob');
    publishPost(node, 'bob', post);
    const forum = await openThread(subTopic.id);
    const edited = await perform(() =>
      forum.actions.updatePost({ postId: post.id, content: 'changed' })
    );
    const deleted = await perform(() =>
      forum.actions.deletePost({ postId: post.id })
    );
    expect([edited.ok, deleted.ok]).toEqual([false, false]);
    expect(node.count(PUBLISH)).toBe(0);
  });

  test('a post counts as published when only its index failed', async () => {
    node.intercept = ({ action, resources }) => {
      if (action !== PUBLISH) {
        return undefined;
      }
      const [post, index] = resources as PublishedResource[];
      node.accept(post);
      return Promise.reject({
        message: 'Some resources have failed to publish.',
        error: {
          unsuccessfulPublishes: [
            { identifier: index.identifier, reason: 'timeout' },
          ],
        },
      });
    };
    const forum = await openThread(subTopic.id);
    const result = await perform(() =>
      forum.actions.createPost({ subTopicId: subTopic.id, content: 'once' })
    );
    expect(result.ok).toBe(true);
    expect(forum.contents()).toEqual(['once']);
  });

  test('an account without a name is told to register one', async () => {
    signIn(null, 'Qnameless');
    const forum = await openThread(subTopic.id);
    const result = await perform(() =>
      forum.actions.createPost({ subTopicId: subTopic.id, content: 'hi' })
    );
    expect(result.error).toContain('no registered Qortal name');
    expect(node.count(PUBLISH)).toBe(0);
  });

  test('a sub-topic locked meanwhile accepts no posts', async () => {
    const forum = await openThread(subTopic.id);
    publishSubTopic(node, 'adam', { ...subTopic, status: 'locked' });
    const result = await perform(() =>
      forum.actions.createPost({ subTopicId: subTopic.id, content: 'hi' })
    );
    expect(result).toEqual({ ok: false, error: 'This sub-topic is locked.' });
  });
});

describe('likes, votes and tips', () => {
  test('a declined like is reported and not shown', async () => {
    const post = makePost('bob', subTopic.id, 'nice');
    publishPost(node, 'bob', post);
    const forum = await openThread(subTopic.id);
    node.intercept = ({ action }) =>
      action === PUBLISH
        ? Promise.reject({ error: 'User declined request' })
        : undefined;
    const result = await perform(() => forum.actions.likePost(post.id));
    expect(result).toEqual({ ok: false, error: 'User declined request' });
    expect(forum.post(post.id)?.likes).toBe(0);
    expect(node.count(PUBLISH)).toBe(1);
  });

  test('a like needs one approval and cannot be given twice', async () => {
    const post = makePost('bob', subTopic.id, 'nice');
    publishPost(node, 'bob', post);
    const forum = await openThread(subTopic.id);
    const results = await perform(() =>
      Promise.all([
        forum.actions.likePost(post.id),
        forum.actions.likePost(post.id),
      ])
    );
    const later = await perform(() => forum.actions.likePost(post.id));
    expect([...results, later].map((result) => result.ok)).toEqual([
      true,
      false,
      false,
    ]);
    expect(forum.post(post.id)?.likes).toBe(1);
    expect(node.count(PUBLISH)).toBe(1);
    expect(node.count('PUBLISH_QDN_RESOURCE')).toBe(0);
  });

  test('a later like keeps the vote and the tip of the same person', async () => {
    const poll: PostPoll = {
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
    };
    const post = makePost('bob', subTopic.id, 'vote', { poll });
    publishPost(node, 'bob', post);
    const forum = await openThread(subTopic.id);
    await perform(() =>
      forum.actions.voteOnPoll({ postId: post.id, optionIds: ['yes'] })
    );
    await perform(() => forum.actions.tipPost(post.id));
    await perform(() => forum.actions.likePost(post.id));
    const shown = forum.post(post.id);
    expect(shown?.poll?.votes).toMatchObject([
      { voterId: 'Qalice', optionIds: ['yes'] },
    ]);
    expect([shown?.tips, shown?.likes]).toEqual([1, 1]);
  });
});

describe('moderation and roles', () => {
  const assignment = { address: 'Qnew', role: 'Moderator' } as const;

  test('an admin setting keeps changes made meanwhile', async () => {
    signIn('adam', 'Qadmin');
    const forum = await openForum();
    await forum.untilReady();
    publishSubTopic(node, 'sysop', { ...subTopic, isPinned: true });
    const result = await perform(() =>
      forum.actions.toggleSubTopicSolved({ subTopicId: subTopic.id })
    );
    expect(result.ok).toBe(true);
    expect(forum.data.subTopics[0]).toMatchObject({
      isSolved: true,
      isPinned: true,
      authorUserId: 'bob',
    });
  });

  test('an unreadable role list is never replaced by a new one', async () => {
    signIn('sysop', node.owners.sysop);
    node.intercept = ({ action, identifier }) =>
      action === 'FETCH_QDN_RESOURCE' && identifier === ROLE_REGISTRY_IDENTIFIER
        ? Promise.reject(missingFile())
        : undefined;
    const forum = await openForum();
    await forum.untilReady();
    expect(forum.data.areRolesCurrent).toBe(false);
    const refused = await perform(() =>
      forum.actions.upsertRoleAssignment(assignment)
    );
    expect(refused.ok).toBe(false);
    expect(node.count('PUBLISH_QDN_RESOURCE')).toBe(0);

    node.intercept = () => undefined;
    const saved = await perform(() =>
      forum.actions.upsertRoleAssignment(assignment)
    );
    expect(saved.ok).toBe(true);
    expect(node.find('sysop', ROLE_REGISTRY_IDENTIFIER)).toMatchObject({
      registry: { admins: ['Qadmin'], moderators: ['Qmoderator', 'Qnew'] },
    });
  });

  test('a Super Admin is told that only the SysOp can change roles', async () => {
    publishRoles(node, 'sysop', { sysOps: ['Qalice'] });
    publishRoles(node, 'mallory', { sysOps: ['Qmallory'] });
    const forum = await openForum();
    await forum.untilReady();
    expect(forum.data.currentUser.role).toBe('SuperAdmin');
    expect(forum.data.roleRegistry.sysOps).toEqual(['Qalice']);
    const result = await perform(() =>
      forum.actions.upsertRoleAssignment(assignment)
    );
    expect(result).toEqual({
      ok: false,
      error: 'Only the SysOp can manage forum roles.',
    });
  });
});
