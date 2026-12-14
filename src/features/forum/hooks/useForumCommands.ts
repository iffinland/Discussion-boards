import { useCallback, useMemo, useRef } from 'react';

import {
  getAttachmentExtension,
  getAttachmentSizeLimit,
  isAllowedAttachmentFile,
} from '../../../services/forum/attachments';
import { canAccessSubTopic } from '../../../services/forum/forumAccess';
import {
  emptyActivity,
  emptyModeration,
  parseActivity,
  parseModeration,
  type PostField,
  type ThreadActivityPayload,
  type ThreadField,
} from '../../../services/forum/forumActions';
import { generateForumEntityId } from '../../../services/forum/forumId';
import {
  toActivityIdentifier,
  toModerationIdentifier,
} from '../../../services/forum/forumIdentifiers';
import {
  canChangeRole,
  isAdminRole,
  isModeratorRole,
  isSuperAdminRole,
  resolveRoleForAddress,
} from '../../../services/forum/forumRoles';
import { encodeQdnImageTag } from '../../../services/forum/richText';
import {
  forumQdnService,
  type ForumPublication,
  type ForumStructure,
  type ForumThread,
} from '../../../services/qdn/forumQdnService';
import {
  readOwnDocument,
  rememberPublication,
} from '../../../services/qdn/forumRecords';
import {
  forumRolesService,
  type ForumAuthority,
} from '../../../services/qdn/forumRolesService';
import { forumSearchIndexService } from '../../../services/qdn/forumSearchIndexService';
import {
  publishQortalResources,
  QortalTimeoutError,
  type QortalResourceToPublish,
} from '../../../services/qortal/qortalClient';
import type {
  Post,
  PostAttachment,
  PostPoll,
  SubTopic,
  Topic,
  TopicAccess,
  User,
  UserRole,
} from '../../../types';
import type {
  ForumMutationResult,
  ForumPollDraft,
  ForumUploadAttachmentResult,
  ForumUploadImageResult,
} from '../types';

type UseForumCommandsParams = {
  currentUser: User;
  /** The registered name to publish under, if the account has one. */
  publishingName: string | null;
  authenticatedAddress: string | null;
  authority: ForumAuthority;
  posts: Post[];
  reloadAuthority: () => Promise<ForumAuthority>;
  reloadStructure: (
    roles: ForumAuthority['rolesByName']
  ) => Promise<ForumStructure>;
  reloadThread: (subTopicId: string) => Promise<ForumThread>;
};

type TopicSettings = {
  title: string;
  description: string;
  status: Topic['status'];
  subTopicAccess: TopicAccess;
  allowedAddresses: string[];
};

type NewDecision = { value: boolean; at?: number; reason?: string | null };
type ModerationChange = {
  thread?: Partial<Record<ThreadField, NewDecision>>;
  posts?: Record<string, Partial<Record<PostField, NewDecision>>>;
};

type StructureChange = {
  topics?: Topic[];
  subTopics?: SubTopic[];
  moderation?: Record<string, ModerationChange>;
};

/** A problem the user can read and act on. */
class CommandError extends Error {}

const WALLET_ADDRESS_PATTERN = /^Q[1-9A-HJ-NP-Za-km-z]{33}$/;
const TOPIC_DESCRIPTION_MAX_LENGTH = 250;

const normalizeAddressList = (input: string[]) => {
  const seen = new Set<string>();
  const next: string[] = [];

  input.forEach((value) => {
    const normalized = value.trim();
    if (!normalized || seen.has(normalized)) {
      return;
    }

    seen.add(normalized);
    next.push(normalized);
  });

  return next;
};

const normalizePollDraft = (draft: ForumPollDraft | null) => {
  if (!draft) {
    return null;
  }

  const question = draft.question.trim();
  const description = draft.description.trim();
  const options = draft.options
    .map((option) => option.trim())
    .filter(Boolean)
    .slice(0, 6);

  if (!question && options.length === 0 && !description) {
    return null;
  }

  if (!question) {
    throw new CommandError('Poll question is required.');
  }

  if (options.length < 2) {
    throw new CommandError('Poll requires at least two answer options.');
  }

  let closesAt: string | null = null;
  if (draft.closesAt) {
    const closesAtDate = new Date(draft.closesAt);
    if (Number.isNaN(closesAtDate.getTime())) {
      throw new CommandError('Poll closing date is invalid.');
    }

    if (closesAtDate.getTime() <= Date.now()) {
      throw new CommandError('Poll closing date must be in the future.');
    }

    closesAt = closesAtDate.toISOString();
  }

  return {
    question,
    description,
    mode: draft.mode,
    options,
    closesAt,
  };
};

const isPollClosed = (poll: PostPoll) => {
  if (poll.closedAt) {
    return true;
  }

  return Boolean(
    poll.closesAt && new Date(poll.closesAt).getTime() <= Date.now()
  );
};

const canCreateSubTopicForTopic = (
  topic: Topic,
  user: User,
  address: string | null
) => {
  if (
    user.role === 'SysOp' ||
    user.role === 'SuperAdmin' ||
    user.role === 'Admin'
  ) {
    return true;
  }

  if (topic.status === 'locked') {
    return false;
  }

  switch (topic.subTopicAccess) {
    case 'everyone':
      return true;
    case 'moderators':
      return isModeratorRole(user.role);
    case 'admins':
      return isAdminRole(user.role);
    case 'custom':
      return Boolean(address && topic.allowedAddresses.includes(address));
    default:
      return false;
  }
};

const validateText = (label: string, title: string, description: string) => {
  if (!title.trim() || !description.trim()) {
    throw new CommandError(`${label} title and description are required.`);
  }
  if (description.trim().length > TOPIC_DESCRIPTION_MAX_LENGTH) {
    throw new CommandError(
      `${label} description must be ${TOPIC_DESCRIPTION_MAX_LENGTH} characters or less.`
    );
  }
};

const validateAccess = (access: TopicAccess, allowedAddresses: string[]) => {
  if (access === 'custom' && allowedAddresses.length === 0) {
    throw new CommandError(
      'Add at least one wallet address for specific-wallet access.'
    );
  }
};

const isSameText = (a: string, b: string) =>
  a.trim().toLowerCase() === b.trim().toLowerCase();

const likeKeyOf = (address: string | null, name: string) =>
  address ? `addr:${address.toLowerCase()}` : `user:${name.toLowerCase()}`;

const mergeById = <T extends { id: string }>(items: T[], changed: T[] = []) => {
  const byId = new Map(items.map((item) => [item.id, item]));
  changed.forEach((item) => byId.set(item.id, item));
  return [...byId.values()];
};

const toFailure = (error: unknown, fallback: string): ForumMutationResult => {
  if (error instanceof QortalTimeoutError) {
    return {
      ok: false,
      error:
        'Hub did not report the result in time. Check whether the change has appeared before trying again.',
    };
  }
  return {
    ok: false,
    error: error instanceof Error && error.message ? error.message : fallback,
  };
};

/**
 * Publishes the documents with one approval. The index only speeds up the first
 * view, so a failed index does not make the action fail.
 */
const publishDocuments = async (
  name: string,
  publications: ForumPublication[],
  indexes: QortalResourceToPublish[]
): Promise<ForumMutationResult> => {
  const outcome = await publishQortalResources([
    ...publications.map((item) => item.resource),
    ...indexes,
  ]);
  const isPublished = (item: ForumPublication) =>
    outcome.published.includes(item.resource.identifier);
  const reasonFor = (item: ForumPublication) =>
    outcome.failed.find(
      (entry) => entry.identifier === item.resource.identifier
    )?.reason ?? 'Publishing failed.';

  publications.filter(isPublished).forEach((item) => {
    rememberPublication({
      name,
      identifier: item.resource.identifier,
      payload: item.payload,
      publishedAt: item.payload.updatedAt,
    });
  });

  const failed = publications.filter((item) => !isPublished(item));
  if (failed.length === publications.length) {
    throw new CommandError(reasonFor(failed[0]));
  }
  return failed.length > 0
    ? {
        ok: true,
        warning: `${failed.length} of ${publications.length} changes were not published: ${reasonFor(failed[0])}`,
      }
    : { ok: true };
};

const toDecisions = <TField extends string>(
  changes: Partial<Record<TField, NewDecision>> = {}
) =>
  Object.fromEntries(
    Object.entries<NewDecision | undefined>(changes).flatMap(
      ([field, change]) =>
        change
          ? [
              [
                field,
                {
                  value: change.value,
                  at: change.at ?? Date.now(),
                  reason: change.reason?.trim() || null,
                },
              ],
            ]
          : []
    )
  );

/** Adds new decisions to the ones the person has made in this thread before. */
const prepareModeration = async (
  name: string,
  subTopicId: string,
  change: ModerationChange
) => {
  const current =
    parseModeration(
      await readOwnDocument(name, toModerationIdentifier(subTopicId))
    ) ?? emptyModeration();
  return forumQdnService.buildModerationPublication(
    subTopicId,
    {
      ...current,
      thread: { ...current.thread, ...toDecisions(change.thread) },
      posts: {
        ...current.posts,
        ...Object.fromEntries(
          Object.entries(change.posts ?? {}).map(([postId, decisions]) => [
            postId,
            { ...current.posts[postId], ...toDecisions(decisions) },
          ])
        ),
      },
    },
    name
  );
};

export const useForumCommands = ({
  currentUser,
  publishingName,
  authenticatedAddress,
  authority,
  posts,
  reloadAuthority,
  reloadStructure,
  reloadThread,
}: UseForumCommandsParams) => {
  const { rolesByName } = authority;
  const runningRef = useRef(new Set<string>());
  const publisherError = authenticatedAddress
    ? 'Your account has no registered Qortal name. Register a name in Hub before publishing.'
    : 'Authenticate with Qortal first.';

  /** Runs one command at a time per key and turns errors into a result. */
  const run = useCallback(
    async (
      key: string,
      fallbackError: string,
      command: (name: string) => Promise<ForumMutationResult>
    ): Promise<ForumMutationResult> => {
      if (!publishingName) {
        return { ok: false, error: publisherError };
      }
      if (runningRef.current.has(key)) {
        return { ok: false, error: 'This action is already in progress.' };
      }

      runningRef.current.add(key);
      try {
        return await command(publishingName);
      } catch (error) {
        return toFailure(error, fallbackError);
      } finally {
        runningRef.current.delete(key);
      }
    },
    [publisherError, publishingName]
  );

  /** Applies a change to the current published state, never to a stale copy. */
  const changeStructure = useCallback(
    async (
      name: string,
      change: (current: ForumStructure) => StructureChange
    ): Promise<ForumMutationResult> => {
      const current = await reloadStructure(rolesByName);
      const { topics = [], subTopics = [], moderation = {} } = change(current);
      const publications = [
        ...topics.map((topic) =>
          forumQdnService.buildTopicPublication(topic, name)
        ),
        ...subTopics.map((subTopic) =>
          forumQdnService.buildSubTopicPublication(subTopic, name)
        ),
        ...(await Promise.all(
          Object.entries(moderation).map(([subTopicId, item]) =>
            prepareModeration(name, subTopicId, item)
          )
        )),
      ];
      if (publications.length === 0) {
        return { ok: true };
      }
      if (
        [...topics, ...subTopics].some((item) =>
          current.incompleteIds.includes(item.id)
        )
      ) {
        throw new CommandError(
          'The newest version is still being downloaded to this node. Try again in a moment.'
        );
      }

      // The index only speeds up the first view, and only admins are trusted.
      const indexes =
        current.isIncomplete ||
        !isAdminRole(currentUser.role) ||
        topics.length + subTopics.length === 0
          ? []
          : [
              forumSearchIndexService.buildTopicDirectoryIndexPublishResource(
                mergeById(current.topics, topics).sort(
                  (a, b) => a.sortOrder - b.sortOrder
                ),
                mergeById(current.subTopics, subTopics),
                name
              ),
            ];
      const result = await publishDocuments(name, publications, indexes);
      await reloadStructure(rolesByName).catch(() => undefined);
      return result;
    },
    [currentUser.role, reloadStructure, rolesByName]
  );

  /** Publishes to a thread after reading it again, then shows the result. */
  const changeThread = useCallback(
    async (
      name: string,
      subTopicId: string,
      prepare: (
        current: ForumThread
      ) => ForumPublication | Promise<ForumPublication>
    ): Promise<ForumMutationResult> => {
      const publication = await prepare(await reloadThread(subTopicId));
      const result = await publishDocuments(name, [publication], []);
      await reloadThread(subTopicId).catch(() => undefined);
      return result;
    },
    [reloadThread]
  );

  /** Commands that write to the same document of the person share a scope. */
  const changePost = useCallback(
    (
      scope: 'post' | 'activity' | 'moderation',
      postId: string,
      fallbackError: string,
      prepare: (
        target: Post,
        name: string
      ) => ForumPublication | Promise<ForumPublication>
    ) => {
      const known = posts.find((post) => post.id === postId);
      return run(
        `${scope}:${scope === 'post' ? postId : known?.subTopicId}`,
        fallbackError,
        async (name) => {
          if (!known) {
            throw new CommandError('Post not found.');
          }
          return changeThread(name, known.subTopicId, (thread) => {
            const target = thread.posts.find((post) => post.id === postId);
            if (!target) {
              throw new CommandError(
                thread.isIncomplete
                  ? 'This post is still being downloaded to this node. Try again in a moment.'
                  : 'This post is no longer available.'
              );
            }
            return prepare(target, name);
          });
        }
      );
    },
    [changeThread, posts, run]
  );

  const moderatePost = useCallback(
    (
      postId: string,
      fallbackError: string,
      decide: (target: Post) => Partial<Record<PostField, NewDecision>>
    ) =>
      changePost('moderation', postId, fallbackError, (target, name) =>
        prepareModeration(name, target.subTopicId, {
          posts: { [postId]: decide(target) },
        })
      ),
    [changePost]
  );

  /** Changes the person's own likes and tips in the thread of the post. */
  const changeActivity = useCallback(
    async (
      name: string,
      subTopicId: string,
      change: (current: ThreadActivityPayload) => ThreadActivityPayload
    ) => {
      const own =
        parseActivity(
          await readOwnDocument(name, toActivityIdentifier(subTopicId))
        ) ?? emptyActivity();
      return forumQdnService.buildActivityPublication(
        subTopicId,
        change(own),
        name
      );
    },
    []
  );

  const createTopic = useCallback(
    (input: TopicSettings) =>
      run('create-topic', 'Failed to publish topic.', async (name) => {
        if (!isAdminRole(currentUser.role)) {
          throw new CommandError(
            'Only admins, Super Admins and SysOp can create main topics.'
          );
        }
        validateText('Main topic', input.title, input.description);
        const allowedAddresses = normalizeAddressList(input.allowedAddresses);
        validateAccess(input.subTopicAccess, allowedAddresses);

        return changeStructure(name, ({ topics }) => {
          if (topics.some((topic) => isSameText(topic.title, input.title))) {
            throw new CommandError('A topic with this title already exists.');
          }
          return {
            topics: [
              {
                id: generateForumEntityId('topic', name),
                title: input.title.trim(),
                description: input.description.trim(),
                createdByUserId: name,
                createdAt: new Date().toISOString(),
                sortOrder:
                  Math.max(-1, ...topics.map((topic) => topic.sortOrder)) + 1,
                status: input.status,
                visibility: 'visible',
                subTopicAccess: input.subTopicAccess,
                allowedAddresses,
              },
            ],
          };
        });
      }),
    [changeStructure, currentUser.role, run]
  );

  const reorderTopics = useCallback(
    (orderedTopicIds: string[]) =>
      run('reorder-topics', 'Failed to reorder topics.', async (name) => {
        if (!isSuperAdminRole(currentUser.role)) {
          throw new CommandError(
            'Only Super Admins and SysOp can reorder main topics.'
          );
        }
        return changeStructure(name, ({ topics }) => {
          if (
            orderedTopicIds.length !== topics.length ||
            topics.some((topic) => !orderedTopicIds.includes(topic.id))
          ) {
            throw new CommandError(
              'The topic list has changed. Check the order and try again.'
            );
          }
          return {
            topics: topics
              .filter(
                (topic) => topic.sortOrder !== orderedTopicIds.indexOf(topic.id)
              )
              .map((topic) => ({
                ...topic,
                sortOrder: orderedTopicIds.indexOf(topic.id),
              })),
          };
        });
      }),
    [changeStructure, currentUser.role, run]
  );

  const reorderPinnedSubTopics = useCallback(
    (input: { topicId: string; orderedPinnedSubTopicIds: string[] }) =>
      run(
        'reorder-subtopics',
        'Failed to reorder pinned sub-topics.',
        async (name) => {
          if (!isSuperAdminRole(currentUser.role)) {
            throw new CommandError(
              'Only Super Admins and SysOp can reorder pinned sub-topics.'
            );
          }
          const orderedIds = input.orderedPinnedSubTopicIds;
          const firstMs = Date.now() - orderedIds.length * 1000;

          return changeStructure(name, ({ subTopics }) => {
            const pinned = subTopics.filter(
              (item) => item.topicId === input.topicId && item.isPinned
            );
            if (
              pinned.length !== orderedIds.length ||
              pinned.some((item) => !orderedIds.includes(item.id))
            ) {
              throw new CommandError(
                'The pinned sub-topics have changed. Check the order and try again.'
              );
            }
            return pinned.length < 2
              ? {}
              : {
                  moderation: Object.fromEntries(
                    orderedIds.map((id, index) => [
                      id,
                      {
                        thread: {
                          pinned: { value: true, at: firstMs + index * 1000 },
                        },
                      },
                    ])
                  ),
                };
          });
        }
      ),
    [changeStructure, currentUser.role, run]
  );

  const createSubTopic = useCallback(
    async (input: {
      topicId: string;
      title: string;
      description: string;
      access: TopicAccess;
      allowedAddresses: string[];
      isPoll?: boolean;
    }): Promise<ForumMutationResult> => {
      let subTopicId: string | undefined;
      const result = await run(
        'create-subtopic',
        'Failed to publish sub-topic.',
        async (name) => {
          validateText('Sub-topic', input.title, input.description);
          const allowedAddresses = normalizeAddressList(input.allowedAddresses);
          validateAccess(input.access, allowedAddresses);

          return changeStructure(name, ({ topics, subTopics }) => {
            const parent = topics.find((topic) => topic.id === input.topicId);
            if (!parent) {
              throw new CommandError('Main topic not found.');
            }
            if (
              !canCreateSubTopicForTopic(
                parent,
                currentUser,
                authenticatedAddress
              )
            ) {
              throw new CommandError(
                'You do not have permission to create a sub-topic under this main topic.'
              );
            }
            if (
              subTopics.some(
                (item) =>
                  item.topicId === parent.id &&
                  isSameText(item.title, input.title)
              )
            ) {
              throw new CommandError(
                'This sub-topic title already exists under selected main topic.'
              );
            }

            const createdAt = new Date().toISOString();
            subTopicId = generateForumEntityId('subtopic', name);
            return {
              subTopics: [
                {
                  id: subTopicId,
                  topicId: parent.id,
                  title: input.title.trim(),
                  description: input.description.trim(),
                  authorUserId: name,
                  createdAt,
                  lastPostAt: createdAt,
                  lastPostAuthorUserId: name,
                  isPinned: false,
                  pinnedAt: null,
                  isSolved: false,
                  solvedAt: null,
                  solvedByUserId: null,
                  isPoll: input.isPoll === true,
                  access: input.access,
                  allowedAddresses,
                  status: 'open',
                  visibility: 'visible',
                  lastModerationAction: null,
                  lastModerationReason: null,
                  lastModeratedByUserId: null,
                  lastModeratedAt: null,
                },
              ],
            };
          });
        }
      );
      return result.ok ? { ...result, subTopicId } : result;
    },
    [authenticatedAddress, changeStructure, currentUser, run]
  );

  const updateTopicSettings = useCallback(
    (
      input: TopicSettings & {
        topicId: string;
        visibility: Topic['visibility'];
      }
    ) =>
      run(
        `topic:${input.topicId}`,
        'Failed to update main topic.',
        async (name) => {
          if (!isAdminRole(currentUser.role)) {
            throw new CommandError('Only admins can manage main topics.');
          }
          validateText('Main topic', input.title, input.description);
          const allowedAddresses = normalizeAddressList(input.allowedAddresses);
          validateAccess(input.subTopicAccess, allowedAddresses);

          return changeStructure(name, ({ topics }) => {
            const target = topics.find((topic) => topic.id === input.topicId);
            if (!target) {
              throw new CommandError('Main topic not found.');
            }
            return {
              topics: [
                {
                  ...target,
                  title: input.title.trim(),
                  description: input.description.trim(),
                  status: input.status,
                  visibility: input.visibility,
                  subTopicAccess: input.subTopicAccess,
                  allowedAddresses,
                },
              ],
            };
          });
        }
      ),
    [changeStructure, currentUser.role, run]
  );

  const updateSubTopicSettings = useCallback(
    (input: {
      subTopicId: string;
      topicId?: string;
      title: string;
      description: string;
      status: SubTopic['status'];
      visibility: SubTopic['visibility'];
      isPinned: boolean;
      isSolved: boolean;
      isPoll?: boolean;
      access: TopicAccess;
      allowedAddresses: string[];
      moderationReason?: string | null;
    }) =>
      run(
        `moderation:${input.subTopicId}`,
        'Failed to update sub-topic.',
        async (name) => {
          if (!isModeratorRole(currentUser.role)) {
            throw new CommandError(
              'Only moderators, admins, Super Admins and SysOp can manage sub-topics.'
            );
          }
          validateText('Sub-topic', input.title, input.description);
          const allowedAddresses = normalizeAddressList(input.allowedAddresses);
          validateAccess(input.access, allowedAddresses);

          return changeStructure(name, ({ topics, subTopics }) => {
            const target = subTopics.find(
              (item) => item.id === input.subTopicId
            );
            if (!target) {
              throw new CommandError('Sub-topic not found.');
            }
            const topicId = input.topicId?.trim() || target.topicId;
            if (!topics.some((topic) => topic.id === topicId)) {
              throw new CommandError('Target main topic not found.');
            }

            const next: SubTopic = {
              ...target,
              topicId,
              title: input.title.trim(),
              description: input.description.trim(),
              isPoll: input.isPoll ?? target.isPoll,
              access: input.access,
              allowedAddresses,
            };
            const isTextChanged =
              JSON.stringify(next) !== JSON.stringify(target);
            const wanted: Record<ThreadField, [was: boolean, is: boolean]> = {
              locked: [target.status === 'locked', input.status === 'locked'],
              hidden: [
                target.visibility === 'hidden',
                input.visibility === 'hidden',
              ],
              pinned: [target.isPinned, input.isPinned],
              solved: [target.isSolved, input.isSolved],
            };
            const thread: ModerationChange['thread'] = {};
            (Object.keys(wanted) as ThreadField[]).forEach((field) => {
              const [was, is] = wanted[field];
              if (was !== is) {
                thread[field] = { value: is, reason: input.moderationReason };
              }
            });
            if (
              currentUser.role === 'Moderator' &&
              (isTextChanged || thread.hidden || thread.pinned)
            ) {
              throw new CommandError(
                'Moderators can only lock and solve sub-topics. Ask an admin for other changes.'
              );
            }

            return {
              subTopics: isTextChanged ? [next] : [],
              moderation:
                Object.keys(thread).length > 0
                  ? { [target.id]: { thread } }
                  : {},
            };
          });
        }
      ),
    [changeStructure, currentUser.role, run]
  );

  const toggleSubTopicSolved = useCallback(
    (input: { subTopicId: string; reason?: string | null }) =>
      run(
        `moderation:${input.subTopicId}`,
        'Failed to update solved state.',
        async (name) => {
          if (!isModeratorRole(currentUser.role)) {
            throw new CommandError(
              'Only moderators, admins, Super Admins and SysOp can change solved state.'
            );
          }
          return changeStructure(name, ({ subTopics }) => {
            const target = subTopics.find(
              (item) => item.id === input.subTopicId
            );
            if (!target) {
              throw new CommandError('Sub-topic not found.');
            }
            return {
              moderation: {
                [target.id]: {
                  thread: {
                    solved: { value: !target.isSolved, reason: input.reason },
                  },
                },
              },
            };
          });
        }
      ),
    [changeStructure, currentUser.role, run]
  );

  const changeRole = useCallback(
    (address: string, role: UserRole) =>
      run('roles', 'Failed to change the role.', async (name) => {
        if (!WALLET_ADDRESS_PATTERN.test(address)) {
          throw new CommandError('Enter a valid Qortal wallet address.');
        }
        const latest = await reloadAuthority();
        if (!latest.isCurrent) {
          throw new CommandError(
            'The current roles could not be read, so nothing was changed. Try again in a moment.'
          );
        }
        const actor = resolveRoleForAddress(
          authenticatedAddress,
          latest.registry
        );
        const current = resolveRoleForAddress(address, latest.registry);
        if (!canChangeRole(actor, current, role)) {
          throw new CommandError(
            'You can only give and take away roles that are below your own.'
          );
        }
        if (current === role) {
          throw new CommandError('This wallet already has this role.');
        }

        await forumRolesService.publishRole(address, role, name);
        const updated = await reloadAuthority();
        await reloadStructure(updated.rolesByName).catch(() => undefined);
        return { ok: true };
      }),
    [authenticatedAddress, reloadAuthority, reloadStructure, run]
  );

  const upsertRoleAssignment = useCallback(
    (input: { address: string; role: 'SuperAdmin' | 'Admin' | 'Moderator' }) =>
      changeRole(input.address.trim(), input.role),
    [changeRole]
  );

  const removeRoleAssignment = useCallback(
    (address: string) => changeRole(address.trim(), 'Member'),
    [changeRole]
  );

  const findOpenSubTopic = useCallback(
    (structure: ForumStructure, subTopicId: string) => {
      const target = structure.subTopics.find((item) => item.id === subTopicId);
      if (!target) {
        throw new CommandError('Sub-topic not found.');
      }
      if (
        target.visibility === 'hidden' &&
        !isModeratorRole(currentUser.role)
      ) {
        throw new CommandError('This sub-topic is hidden.');
      }
      if (!canAccessSubTopic(target, currentUser, authenticatedAddress)) {
        throw new CommandError('You do not have access to this sub-topic.');
      }
      return target;
    },
    [authenticatedAddress, currentUser]
  );

  const createPost = useCallback(
    (input: {
      subTopicId: string;
      content: string;
      parentPostId?: string | null;
      attachments?: PostAttachment[];
      poll?: ForumPollDraft | null;
    }) =>
      run('create-post', 'Failed to publish post.', async (name) => {
        const content = input.content.trim();
        const attachments = input.attachments ?? [];
        const draft = normalizePollDraft(input.poll ?? null);
        if (!content && attachments.length === 0 && !draft) {
          throw new CommandError(
            'Post content, attachment or poll is required.'
          );
        }

        const subTopic = findOpenSubTopic(
          await reloadStructure(rolesByName),
          input.subTopicId
        );
        if (subTopic.status === 'locked') {
          throw new CommandError('This sub-topic is locked.');
        }
        if (draft && !subTopic.isPoll) {
          throw new CommandError(
            'Polls can only be added inside Poll / Voting topics.'
          );
        }

        return changeThread(name, subTopic.id, (thread) => {
          if (
            input.parentPostId &&
            !thread.posts.some((post) => post.id === input.parentPostId)
          ) {
            throw new CommandError('The post you are replying to was removed.');
          }

          const createdAt = new Date().toISOString();
          const poll: PostPoll | null = draft && {
            id: generateForumEntityId('poll', name),
            question: draft.question,
            description: draft.description,
            mode: draft.mode,
            options: draft.options.map((label) => ({
              id: generateForumEntityId('option', name),
              label,
            })),
            votes: [],
            closesAt: draft.closesAt,
            closedAt: null,
            closedByUserId: null,
          };
          return forumQdnService.buildPostPublication(
            {
              id: generateForumEntityId('post', name),
              subTopicId: subTopic.id,
              authorUserId: name,
              parentPostId: input.parentPostId ?? null,
              content,
              attachments,
              poll,
              createdAt,
              updatedAt: createdAt,
              isPinned: false,
              pinnedAt: null,
              pinnedByUserId: null,
              likes: 0,
              tips: 0,
              likedByAddresses: [],
            },
            name
          );
        });
      }),
    [changeThread, findOpenSubTopic, reloadStructure, rolesByName, run]
  );

  const updatePost = useCallback(
    (input: {
      postId: string;
      content: string;
      attachments?: PostAttachment[];
    }) =>
      changePost(
        'post',
        input.postId,
        'Failed to update post.',
        (target, name) => {
          const content = input.content.trim();
          const attachments = input.attachments ?? [];
          if (!content && attachments.length === 0) {
            throw new CommandError('Post content or attachment is required.');
          }
          if (!isSameText(target.authorUserId, name)) {
            throw new CommandError('Only owner can edit this post.');
          }

          // Others' likes, votes and tips are in their own documents. What the
          // author did in an earlier version is only here and has to be kept.
          const likedByAddresses = target.likedByAddresses.filter(
            (key) => key === likeKeyOf(authenticatedAddress, name)
          );
          const updatedAt = new Date().toISOString();
          return forumQdnService.buildPostPublication(
            {
              ...target,
              content,
              attachments,
              updatedAt,
              editedAt: updatedAt,
              likes: likedByAddresses.length,
              likedByAddresses,
              tips: 0,
              poll: target.poll && {
                ...target.poll,
                votes: target.poll.votes.filter(
                  (vote) => vote.voterId === (authenticatedAddress ?? name)
                ),
              },
            },
            name
          );
        }
      ),
    [authenticatedAddress, changePost]
  );

  const togglePostPin = useCallback(
    (postId: string) =>
      moderatePost(postId, 'Failed to update pin.', (target) => {
        if (!isModeratorRole(currentUser.role)) {
          throw new CommandError('Only moderators can pin posts.');
        }
        return { pinned: { value: !target.isPinned } };
      }),
    [currentUser.role, moderatePost]
  );

  const voteOnPoll = useCallback(
    (input: { postId: string; optionIds: string[] }) =>
      changePost(
        'post',
        input.postId,
        'Failed to submit vote.',
        (target, name) => {
          const { poll } = target;
          if (!poll) {
            throw new CommandError('Poll not found.');
          }
          if (isPollClosed(poll)) {
            throw new CommandError('This poll is closed.');
          }
          if (
            poll.votes.some(
              (vote) => vote.voterId === (authenticatedAddress ?? name)
            )
          ) {
            throw new CommandError('You have already voted in this poll.');
          }
          const optionIds = [...new Set(input.optionIds)].filter((id) =>
            poll.options.some((option) => option.id === id)
          );
          if (optionIds.length === 0) {
            throw new CommandError('Choose at least one poll option.');
          }
          if (poll.mode === 'single' && optionIds.length > 1) {
            throw new CommandError('This poll allows one answer only.');
          }
          return forumQdnService.buildVotePublication(
            target.id,
            optionIds,
            name
          );
        }
      ),
    [authenticatedAddress, changePost]
  );

  const closePoll = useCallback(
    (input: { postId: string }) =>
      moderatePost(input.postId, 'Failed to close poll.', (target) => {
        if (!isModeratorRole(currentUser.role)) {
          throw new CommandError(
            'Only moderators, admins, Super Admins and SysOp can close polls.'
          );
        }
        if (!target.poll) {
          throw new CommandError('Poll not found.');
        }
        if (target.poll.closedAt) {
          throw new CommandError('This poll is already closed.');
        }
        return { pollClosed: { value: true } };
      }),
    [currentUser.role, moderatePost]
  );

  const deletePost = useCallback(
    (input: { postId: string; reason?: string | null }) => {
      const author = posts.find(
        (post) => post.id === input.postId
      )?.authorUserId;
      if (author && publishingName && !isSameText(author, publishingName)) {
        return moderatePost(input.postId, 'Failed to delete post.', () => {
          if (!isAdminRole(currentUser.role)) {
            throw new CommandError(
              'Only owner, admin, Super Admin or SysOp can delete this post.'
            );
          }
          return { removed: { value: true, reason: input.reason } };
        });
      }
      return changePost(
        'post',
        input.postId,
        'Failed to delete post.',
        (target, name) =>
          // The marker replaces the post, so it must not repeat the content.
          forumQdnService.buildPostPublication(
            {
              ...target,
              content: '',
              attachments: [],
              poll: null,
              likes: 0,
              likedByAddresses: [],
              tips: 0,
              updatedAt: new Date().toISOString(),
            },
            name,
            'deleted'
          )
      );
    },
    [changePost, currentUser.role, moderatePost, posts, publishingName]
  );

  const likePost = useCallback(
    (postId: string) =>
      changePost(
        'activity',
        postId,
        'Failed to publish like.',
        (target, name) => {
          if (
            target.likedByAddresses.includes(
              likeKeyOf(authenticatedAddress, name)
            )
          ) {
            throw new CommandError('You have already liked this post.');
          }
          return changeActivity(name, target.subTopicId, (own) => ({
            ...own,
            likes: [...own.likes, postId],
          }));
        }
      ),
    [authenticatedAddress, changeActivity, changePost]
  );

  /** Publishes the reference to a payment that has already been made. */
  const tipPost = useCallback(
    (postId: string, signature: string) =>
      changePost(
        'activity',
        postId,
        'Failed to add the tip to the post.',
        (target, name) =>
          changeActivity(name, target.subTopicId, (own) => ({
            ...own,
            tips: [...own.tips, { postId, signature }],
          }))
      ),
    [changeActivity, changePost]
  );

  const uploadPostImage = useCallback(
    async (file: File): Promise<ForumUploadImageResult> => {
      if (!publishingName) {
        return { ok: false, error: publisherError };
      }

      try {
        const reference = await forumQdnService.publishPostImage(
          file,
          publishingName
        );
        return {
          ok: true,
          imageTag: encodeQdnImageTag({
            name: reference.name,
            identifier: reference.identifier,
            filename: reference.filename,
          }),
        };
      } catch (error) {
        return {
          ok: false,
          error:
            error instanceof Error ? error.message : 'Failed to upload image.',
        };
      }
    },
    [publisherError, publishingName]
  );

  const uploadPostAttachment = useCallback(
    async (file: File): Promise<ForumUploadAttachmentResult> => {
      if (!publishingName) {
        return { ok: false, error: publisherError };
      }

      if (!isAllowedAttachmentFile(file)) {
        return {
          ok: false,
          error: 'Unsupported attachment type. Use TXT, MD or ZIP.',
        };
      }

      const sizeLimit = getAttachmentSizeLimit(file);
      if (file.size > sizeLimit) {
        return {
          ok: false,
          error:
            getAttachmentExtension(file.name) === 'zip'
              ? 'ZIP attachment is too large. Maximum allowed size is 10 MB.'
              : 'Text attachment is too large. Maximum allowed size is 2 MB.',
        };
      }

      try {
        const reference = await forumQdnService.publishPostAttachment(
          file,
          publishingName
        );

        return {
          ok: true,
          attachment: {
            id: generateForumEntityId('attachment', publishingName),
            service: reference.service,
            name: reference.name,
            identifier: reference.identifier,
            filename: reference.filename,
            mimeType: reference.mimeType,
            size: reference.size,
          },
        };
      } catch (error) {
        return {
          ok: false,
          error:
            error instanceof Error
              ? error.message
              : 'Failed to upload attachment.',
        };
      }
    },
    [publisherError, publishingName]
  );

  return useMemo(
    () => ({
      createTopic,
      reorderTopics,
      reorderPinnedSubTopics,
      createSubTopic,
      updateTopicSettings,
      updateSubTopicSettings,
      toggleSubTopicSolved,
      upsertRoleAssignment,
      removeRoleAssignment,
      createPost,
      updatePost,
      togglePostPin,
      voteOnPoll,
      closePoll,
      deletePost,
      likePost,
      tipPost,
      uploadPostImage,
      uploadPostAttachment,
    }),
    [
      createTopic,
      reorderTopics,
      reorderPinnedSubTopics,
      createSubTopic,
      updateTopicSettings,
      updateSubTopicSettings,
      toggleSubTopicSolved,
      upsertRoleAssignment,
      removeRoleAssignment,
      createPost,
      updatePost,
      togglePostPin,
      voteOnPoll,
      closePoll,
      deletePost,
      likePost,
      tipPost,
      uploadPostImage,
      uploadPostAttachment,
    ]
  );
};

export type ForumCommands = ReturnType<typeof useForumCommands>;
