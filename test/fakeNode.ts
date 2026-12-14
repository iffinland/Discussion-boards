import { generateForumEntityId } from '../src/services/forum/forumId';
import {
  ROLE_REGISTRY_IDENTIFIER,
  SUBTOPIC_PREFIX,
  THREAD_INDEX_PREFIX,
  TOPIC_PREFIX,
  toActivityIdentifier,
  toModerationIdentifier,
  toPostIdentifier,
  toRoleIdentifier,
  toVoteIdentifier,
} from '../src/services/forum/forumIdentifiers';
import type { Post, SubTopic, Topic } from '../src/types';

const SYSOP_ADDRESS = 'QiY1TzA7WYAN8DQpNLFpnWLqFnwnwyviLE';

export type Request = Record<string, unknown> & {
  action: string;
  identifier?: string;
  name?: string;
};
export type PublishedResource = {
  name: string;
  identifier: string;
  data64: string;
};
type Document = {
  name: string;
  identifier: string;
  data: unknown;
  created: number;
  updated?: number;
  signature: string;
};

const decode = (data64: string) =>
  JSON.parse(
    new TextDecoder().decode(
      Uint8Array.from(atob(data64), (char) => char.charCodeAt(0))
    )
  ) as unknown;

/** A Qortal node and Hub in memory. The node, not the document, sets times. */
export const createFakeNode = () => {
  let clock = Date.now() - 60 * 60 * 1000;
  let documents: Document[] = [];
  const owners: Record<string, string> = {
    sysop: SYSOP_ADDRESS,
    adam: 'Qadmin',
    mona: 'Qmoderator',
    alice: 'Qalice',
    bob: 'Qbob',
    carol: 'Qcarol',
    mallory: 'Qmallory',
  };

  const node = {
    owners,
    requests: [] as Request[],
    payments: [] as Array<{
      signature: string;
      creatorAddress: string;
      recipient: string;
    }>,
    /** Return a value to replace an answer, or throw to make it fail. */
    intercept: (() => undefined) as (request: Request) => unknown,

    publish(name: string, identifier: string, data: unknown) {
      const existing = documents.find(
        (item) => item.name === name && item.identifier === identifier
      );
      clock += 1000;
      const next: Document = {
        name,
        identifier,
        data: structuredClone(data),
        created: existing?.created ?? clock,
        updated: existing ? clock : undefined,
        signature: `sig-${clock}-${name}-${identifier}`,
      };
      documents = [...documents.filter((item) => item !== existing), next];
    },

    /** Publishes through Hub, which happens now. */
    accept(resource: PublishedResource) {
      clock = Math.max(clock, Date.now());
      node.publish(resource.name, resource.identifier, decode(resource.data64));
    },

    find: (name: string, identifier: string) =>
      documents.find(
        (item) => item.name === name && item.identifier === identifier
      )?.data as Record<string, unknown> | undefined,

    count: (action: string) =>
      node.requests.filter((request) => request.action === action).length,

    async handle(request: Request): Promise<unknown> {
      node.requests.push(request);
      const replacement = await node.intercept(request);
      if (replacement !== undefined) {
        return replacement;
      }

      switch (request.action) {
        case 'GET_ACCOUNT_NAMES':
          return Object.entries(owners)
            .filter(([, address]) => address === request.address)
            .map(([name]) => ({ name }));
        case 'GET_NAME_DATA':
          return { owner: owners[request.name ?? ''] ?? null };
        case 'SEARCH_QDN_RESOURCES': {
          const offset = Number(request.offset);
          return documents
            .filter((item) =>
              item.identifier.startsWith(request.identifier ?? '')
            )
            .slice(offset, offset + Number(request.limit))
            .map(({ name, identifier, created, updated, signature }) => ({
              name,
              identifier,
              created,
              updated,
              latestSignature: signature,
            }));
        }
        case 'FETCH_QDN_RESOURCE': {
          const data = node.find(request.name ?? '', request.identifier ?? '');
          if (!data) {
            throw missingFile();
          }
          return structuredClone(data);
        }
        case 'SEARCH_TRANSACTIONS':
          return node.payments
            .filter(
              (item) =>
                item.creatorAddress === request.address ||
                item.recipient === request.address
            )
            .map((item) => ({
              ...item,
              type: 'PAYMENT',
              amount: '1.00000000',
            }));
        case 'GET_QDN_RESOURCE_STATUS':
          return { status: 'DOWNLOADING' };
        case 'PUBLISH_QDN_RESOURCE':
          node.accept(request as unknown as PublishedResource);
          return { signature: 'ok' };
        case 'PUBLISH_MULTIPLE_QDN_RESOURCES': {
          const resources = request.resources as PublishedResource[];
          resources.forEach(node.accept);
          return resources.map(() => ({ signature: 'ok' }));
        }
        default:
          return true;
      }
    },
  };
  return node;
};

export type FakeNode = ReturnType<typeof createFakeNode>;

/** The bridge reports failures as plain objects, not as Error instances. */
export const missingFile = () => ({ error: 1401, message: 'File not found' });

const createdAt = '2026-04-01T10:00:00.000Z';

export const makeTopic = (
  name: string,
  change: Partial<Topic> = {}
): Topic => ({
  id: generateForumEntityId('topic', name),
  title: 'General',
  description: 'Everything',
  createdByUserId: name,
  createdAt,
  sortOrder: 0,
  status: 'open',
  visibility: 'visible',
  subTopicAccess: 'everyone',
  allowedAddresses: [],
  ...change,
});

export const makeSubTopic = (
  name: string,
  topicId: string,
  change: Partial<SubTopic> = {}
): SubTopic => ({
  id: generateForumEntityId('subtopic', name),
  topicId,
  title: 'Hello',
  description: 'First thread',
  authorUserId: name,
  createdAt,
  lastPostAt: createdAt,
  lastPostAuthorUserId: name,
  isPinned: false,
  pinnedAt: null,
  isSolved: false,
  solvedAt: null,
  solvedByUserId: null,
  isPoll: false,
  access: 'everyone',
  allowedAddresses: [],
  status: 'open',
  visibility: 'visible',
  lastModerationAction: null,
  lastModerationReason: null,
  lastModeratedByUserId: null,
  lastModeratedAt: null,
  ...change,
});

export const makePost = (
  name: string,
  subTopicId: string,
  content: string,
  change: Partial<Post> = {}
): Post => ({
  id: generateForumEntityId('post', name),
  subTopicId,
  authorUserId: name,
  parentPostId: null,
  content,
  attachments: [],
  poll: null,
  createdAt,
  updatedAt: createdAt,
  isPinned: false,
  pinnedAt: null,
  pinnedByUserId: null,
  likes: 0,
  tips: 0,
  likedByAddresses: [],
  ...change,
});

const envelope = (type: string, status: string) => ({
  version: 1,
  type,
  status,
  updatedAt: 1,
});

export const publishTopic = (node: FakeNode, name: string, topic: Topic) =>
  node.publish(name, `${TOPIC_PREFIX}${topic.id}`, {
    ...envelope('topic', 'active'),
    topic,
  });

export const publishSubTopic = (
  node: FakeNode,
  name: string,
  subTopic: SubTopic
) =>
  node.publish(name, `${SUBTOPIC_PREFIX}${subTopic.id}`, {
    ...envelope('subtopic', 'active'),
    subTopic,
  });

export const publishPost = (
  node: FakeNode,
  name: string,
  post: Post,
  status: 'active' | 'deleted' = 'active'
) =>
  node.publish(name, toPostIdentifier(post.subTopicId, post.id), {
    ...envelope('post', status),
    post,
  });

export const publishThreadIndex = (
  node: FakeNode,
  name: string,
  subTopicId: string,
  posts: Post[]
) => {
  const updatedAt = Date.now();
  node.publish(name, `${THREAD_INDEX_PREFIX}${subTopicId}`, {
    version: 1,
    type: 'thread-search-index',
    updatedAt,
    snapshot: {
      subTopicId,
      updatedAt,
      posts: posts.map((post) => ({ ...post, postId: post.id })),
    },
  });
};

export const publishRoles = (
  node: FakeNode,
  name: string,
  roles: { sysOps?: string[]; admins?: string[]; moderators?: string[] }
) =>
  node.publish(name, ROLE_REGISTRY_IDENTIFIER, {
    version: 1,
    type: 'role-registry',
    updatedAt: 1,
    registry: { sysOps: [], admins: [], moderators: [], ...roles },
  });

export const publishModeration = (
  node: FakeNode,
  name: string,
  subTopicId: string,
  decisions: {
    thread?: Record<string, boolean>;
    posts?: Record<string, Record<string, boolean>>;
  },
  at = Date.now()
) => {
  const toDecisions = (values: Record<string, boolean> = {}) =>
    Object.fromEntries(
      Object.entries(values).map(([field, value]) => [field, { value, at }])
    );
  node.publish(name, toModerationIdentifier(subTopicId), {
    version: 1,
    type: 'thread-moderation',
    updatedAt: 1,
    thread: toDecisions(decisions.thread),
    posts: Object.fromEntries(
      Object.entries(decisions.posts ?? {}).map(([id, values]) => [
        id,
        toDecisions(values),
      ])
    ),
  });
};

export const publishRole = (
  node: FakeNode,
  name: string,
  address: string,
  role: string
) =>
  node.publish(name, toRoleIdentifier(address), {
    version: 1,
    type: 'role-decision',
    updatedAt: 1,
    address,
    role,
  });

export const publishVote = (
  node: FakeNode,
  name: string,
  postId: string,
  optionIds: string[]
) =>
  node.publish(name, toVoteIdentifier(postId), {
    version: 1,
    type: 'poll-vote',
    updatedAt: 1,
    postId,
    optionIds,
  });

export const publishActivity = (
  node: FakeNode,
  name: string,
  subTopicId: string,
  activity: {
    likes?: string[];
    tips?: Array<{ postId: string; signature: string }>;
  }
) =>
  node.publish(name, toActivityIdentifier(subTopicId), {
    version: 1,
    type: 'thread-activity',
    updatedAt: 1,
    likes: [],
    tips: [],
    ...activity,
  });
