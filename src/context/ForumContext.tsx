import {
  createContext,
  useContext,
  useEffect,
  useMemo,
  useRef,
  type ReactNode,
} from 'react';

import {
  useForumCommands,
  type ForumCommands,
} from '../features/forum/hooks/useForumCommands';
import {
  useForumDataQuery,
  type ForumLoadStatus,
} from '../features/forum/hooks/useForumDataQuery';
import {
  useForumThreads,
  type ThreadState,
} from '../features/forum/hooks/useForumThreads';
import type { ForumMutationResult } from '../features/forum/types';
import type { RolesByName } from '../services/forum/forumRoles';
import type { ForumRoleRegistry, Post, SubTopic, Topic, User } from '../types';

type ForumDataContextValue = {
  users: User[];
  currentUser: User;
  authenticatedAddress: string | null;
  roleRegistry: ForumRoleRegistry;
  rolesByName: RolesByName;
  /** False while the newest role list could not be read. */
  areRolesCurrent: boolean;
  availableAuthNames: string[];
  activeAuthName: string | null;
  topics: Topic[];
  subTopics: SubTopic[];
  postCounts: Record<string, number>;
  pendingStructureCount: number;
  posts: Post[];
  threadStates: Record<string, ThreadState>;
  isAuthenticated: boolean;
  isAuthReady: boolean;
  loadError: string | null;
  isRetrying: boolean;
  loadingStage: string;
  loadStatus: ForumLoadStatus;
};

type ForumActionsContextValue = ForumCommands & {
  authenticate: () => Promise<void>;
  setCurrentUser: (name: string) => void;
  retryLoadData: () => void;
  loadThreadPosts: (subTopicId: string) => Promise<ForumMutationResult>;
};

const PRELOADED_THREAD_COUNT = 2;

const ForumDataContext = createContext<ForumDataContextValue | null>(null);
const ForumActionsContext = createContext<ForumActionsContextValue | null>(
  null
);

export const ForumProvider = ({ children }: { children: ReactNode }) => {
  const {
    users,
    topics,
    subTopics,
    postCounts,
    pendingStructureCount,
    posts,
    setPosts,
    currentUser,
    publishingName,
    authenticatedAddress,
    authority,
    reloadAuthority,
    reloadStructure,
    availableAuthNames,
    activeAuthName,
    setActiveAuthName,
    isAuthReady,
    isAuthenticated,
    authenticate,
    loadError,
    isRetrying,
    loadingStage,
    loadStatus,
    retryLoadData,
  } = useForumDataQuery();
  const { threadStates, reloadThread, loadThreadPosts } = useForumThreads({
    rolesByName: authority.rolesByName,
    setPosts,
  });
  const commands = useForumCommands({
    currentUser,
    publishingName,
    authenticatedAddress,
    authority,
    posts,
    reloadAuthority,
    reloadStructure,
    reloadThread,
  });
  const hasPreloadedRef = useRef(false);

  // Open the most active threads ahead of time, once, when the app is idle.
  useEffect(() => {
    if (loadStatus !== 'ready' || hasPreloadedRef.current) {
      return;
    }

    const timeoutId = window.setTimeout(() => {
      hasPreloadedRef.current = true;
      [...subTopics]
        .sort((a, b) => Date.parse(b.lastPostAt) - Date.parse(a.lastPostAt))
        .slice(0, PRELOADED_THREAD_COUNT)
        .forEach((subTopic) => {
          void loadThreadPosts(subTopic.id);
        });
    }, 3000);
    return () => {
      window.clearTimeout(timeoutId);
    };
  }, [loadStatus, loadThreadPosts, subTopics]);

  const dataValue = useMemo<ForumDataContextValue>(
    () => ({
      users,
      currentUser,
      authenticatedAddress,
      roleRegistry: authority.registry,
      rolesByName: authority.rolesByName,
      areRolesCurrent: authority.isCurrent,
      availableAuthNames,
      activeAuthName,
      topics,
      subTopics,
      postCounts,
      pendingStructureCount,
      posts,
      threadStates,
      isAuthenticated,
      isAuthReady,
      loadError,
      isRetrying,
      loadingStage,
      loadStatus,
    }),
    [
      users,
      currentUser,
      authenticatedAddress,
      authority,
      availableAuthNames,
      activeAuthName,
      topics,
      subTopics,
      postCounts,
      pendingStructureCount,
      posts,
      threadStates,
      isAuthenticated,
      isAuthReady,
      loadError,
      isRetrying,
      loadingStage,
      loadStatus,
    ]
  );

  const actionsValue = useMemo<ForumActionsContextValue>(
    () => ({
      ...commands,
      authenticate,
      setCurrentUser: setActiveAuthName,
      retryLoadData,
      loadThreadPosts,
    }),
    [authenticate, commands, loadThreadPosts, retryLoadData, setActiveAuthName]
  );

  return (
    <ForumDataContext.Provider value={dataValue}>
      <ForumActionsContext.Provider value={actionsValue}>
        {children}
      </ForumActionsContext.Provider>
    </ForumDataContext.Provider>
  );
};

// eslint-disable-next-line react-refresh/only-export-components
export const useForumDataContext = () => {
  const context = useContext(ForumDataContext);

  if (!context) {
    throw new Error('useForumDataContext must be used within ForumProvider');
  }

  return context;
};

// eslint-disable-next-line react-refresh/only-export-components
export const useForumActionsContext = () => {
  const context = useContext(ForumActionsContext);

  if (!context) {
    throw new Error('useForumActionsContext must be used within ForumProvider');
  }

  return context;
};
