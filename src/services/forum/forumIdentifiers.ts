import { toPartitionKey } from './forumId';

export const FORUM_SERVICE =
  import.meta.env.VITE_QORTAL_QDN_SERVICE ?? 'DOCUMENT';
const FORUM_NAMESPACE =
  import.meta.env.VITE_QORTAL_QDN_IDENTIFIER?.trim() || 'qdbm';

export const TOPIC_PREFIX = `${FORUM_NAMESPACE}-topic-`;
export const SUBTOPIC_PREFIX = `${FORUM_NAMESPACE}-sub-`;
export const POST_PREFIX = `${FORUM_NAMESPACE}-post-`;
export const IMAGE_PREFIX = `${FORUM_NAMESPACE}-img-`;
export const ATTACHMENT_PREFIX = `${FORUM_NAMESPACE}-att-`;
export const ROLE_REGISTRY_IDENTIFIER = `${FORUM_NAMESPACE}-roles-default`;
export const TOPIC_DIRECTORY_IDENTIFIER = `${FORUM_NAMESPACE}-index-topics`;
const ACTIVITY_PREFIX = `${FORUM_NAMESPACE}-act-`;
const VOTE_PREFIX = `${FORUM_NAMESPACE}-vote-`;
export const MODERATION_PREFIX = `${FORUM_NAMESPACE}-mod-`;
export const ROLE_PREFIX = `${FORUM_NAMESPACE}-role-`;
export const THREAD_INDEX_PREFIX = `${FORUM_NAMESPACE}-index-thread-`;

const MAX_IDENTIFIER_LENGTH = 64;
const ENTITY_ID_PATTERN =
  /^(topic|subtopic|post)_[0-9a-z]{10}([0-9a-z]{4})_[0-9a-z]{16}$/;
const SCOPED_POST_PATTERN = /^([0-9a-z]{8})-(post_.+)$/;

export const assertIdentifierLength = (identifier: string) => {
  if (identifier.length > MAX_IDENTIFIER_LENGTH) {
    throw new Error(
      `Generated QDN identifier is too long (${identifier.length}). Maximum supported length is ${MAX_IDENTIFIER_LENGTH}.`
    );
  }
};

export const toThreadPartition = (subTopicId: string) =>
  toPartitionKey(subTopicId, 8);

export const toPostIdentifier = (subTopicId: string, postId: string) =>
  `${POST_PREFIX}${toThreadPartition(subTopicId)}-${postId}`;

export const toActivityIdentifier = (subTopicId: string) =>
  `${ACTIVITY_PREFIX}${subTopicId}`;

export const toVoteIdentifier = (postId: string) => `${VOTE_PREFIX}${postId}`;

export const toModerationIdentifier = (subTopicId: string) =>
  `${MODERATION_PREFIX}${subTopicId}`;

/** Searches ignore letter case, so the exact address is in the document. */
export const toRoleIdentifier = (address: string) =>
  `${ROLE_PREFIX}${address.toLowerCase()}`;

/** Early versions published posts without the thread partition. */
export const LEGACY_POST_PREFIX = `${POST_PREFIX}post_`;

export const parsePostIdentifier = (
  identifier: string
): { postId: string; partition: string | null } | null => {
  if (!identifier.startsWith(POST_PREFIX)) {
    return null;
  }

  const rest = identifier.slice(POST_PREFIX.length);
  const scoped = rest.match(SCOPED_POST_PATTERN);
  const postId = scoped ? scoped[2] : rest;
  return ENTITY_ID_PATTERN.test(postId)
    ? { postId, partition: scoped ? scoped[1] : null }
    : null;
};

export const parseEntityIdentifier = (
  identifier: string,
  prefix: string
): string | null => {
  const entityId = identifier.startsWith(prefix)
    ? identifier.slice(prefix.length)
    : '';
  return ENTITY_ID_PATTERN.test(entityId) ? entityId : null;
};

/** Every entity id carries a short hash of the name that created it. */
export const canBeCreatorOf = (entityId: string, name: string) =>
  entityId.match(ENTITY_ID_PATTERN)?.[2] ===
  toPartitionKey(name.toLowerCase(), 4);
