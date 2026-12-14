import {
  useCallback,
  useRef,
  useState,
  type Dispatch,
  type SetStateAction,
} from 'react';

import type { RolesByName } from '../../../services/forum/forumRoles';
import {
  forumQdnService,
  type ForumThread,
} from '../../../services/qdn/forumQdnService';
import type { Post } from '../../../types';
import type { ForumMutationResult } from '../types';

export type ThreadState = {
  /** At least one complete read of the thread has finished. */
  isLoaded: boolean;
  isLoading: boolean;
  pendingCount: number;
  isIncomplete: boolean;
};

const NOT_LOADED: ThreadState = {
  isLoaded: false,
  isLoading: false,
  pendingCount: 0,
  isIncomplete: false,
};

type UseForumThreadsParams = {
  rolesByName: RolesByName;
  setPosts: Dispatch<SetStateAction<Post[]>>;
};

/** Loads threads and keeps track of what has been read. */
export const useForumThreads = ({
  rolesByName,
  setPosts,
}: UseForumThreadsParams) => {
  const [threadStates, setThreadStates] = useState<Record<string, ThreadState>>(
    {}
  );
  const ticketRef = useRef(0);
  const latestStartedRef = useRef(new Map<string, number>());
  const latestAppliedRef = useRef(new Map<string, number>());

  /** Reads the thread from QDN again and shows it. */
  const reloadThread = useCallback(
    async (subTopicId: string): Promise<ForumThread> => {
      ticketRef.current += 1;
      const ticket = ticketRef.current;
      latestStartedRef.current.set(subTopicId, ticket);
      setThreadStates((current) => ({
        ...current,
        [subTopicId]: {
          ...(current[subTopicId] ?? NOT_LOADED),
          isLoading: true,
        },
      }));

      try {
        const thread = await forumQdnService.loadThread(
          subTopicId,
          rolesByName
        );
        if (ticket > (latestAppliedRef.current.get(subTopicId) ?? 0)) {
          latestAppliedRef.current.set(subTopicId, ticket);
          setPosts((current) => [
            ...current.filter((post) => post.subTopicId !== subTopicId),
            ...thread.posts,
          ]);
          setThreadStates((current) => ({
            ...current,
            [subTopicId]: {
              isLoaded: true,
              isLoading: current[subTopicId]?.isLoading ?? false,
              pendingCount: thread.pendingCount,
              isIncomplete: thread.isIncomplete,
            },
          }));
        }
        return thread;
      } finally {
        if (latestStartedRef.current.get(subTopicId) === ticket) {
          setThreadStates((current) => ({
            ...current,
            [subTopicId]: { ...current[subTopicId], isLoading: false },
          }));
        }
      }
    },
    [rolesByName, setPosts]
  );

  const loadThreadPosts = useCallback(
    async (subTopicId: string): Promise<ForumMutationResult> => {
      try {
        await reloadThread(subTopicId);
        return { ok: true };
      } catch (error) {
        return {
          ok: false,
          error:
            error instanceof Error
              ? error.message
              : 'Failed to load thread posts.',
        };
      }
    },
    [reloadThread]
  );

  return { threadStates, reloadThread, loadThreadPosts };
};
