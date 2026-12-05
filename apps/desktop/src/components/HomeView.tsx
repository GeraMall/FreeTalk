import { readAccountView, retainAccountView } from '../lib/account-view-cache';
import { appLanguage, t } from '../lib/app-language';
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
} from 'react';
import {
  Check,
  ChevronRight,
  ChevronDown,
  Clock3,
  DoorOpen,
  History,
  PhoneCall,
  ShieldCheck,
  Store,
  Users,
} from 'lucide-react';
import { ROOM_MAX_PARTICIPANTS } from '@freetalk/config';
import { accountClient, ApiError, type AccountUser } from '../lib/api-client';
import { ChatSendPacer } from '@freetalk/protocol';
import { ChatRealtimeClient } from '../lib/chat-realtime';
import { RetainedRequest } from '../lib/retained-request';
import { uploadPrivateGif } from '../lib/gif-library';
import { clearChatImageCache, seedChatImageCache } from '../lib/chat-image-cache';
import { subscribeSubscriptionStoreRequest } from '../lib/subscription-navigation';
import { collectAccountMediaUrls, warmAccountMediaCache } from '../lib/account-media-cache';
import { dataUrlToBlob } from '../lib/profile';
import {
  ACCOUNT_SIDEBAR_MAX_WIDTH,
  ACCOUNT_SIDEBAR_MIN_WIDTH,
  useAccountSidebarWidth,
} from '../lib/account-sidebar-width';
import { generateRoomCode } from '../lib/room-code';
import type { UpdateStatus } from '../lib/updater';
import {
  hasConversationParticipants,
  uniqueCallParticipants,
  type CallHistoryParticipant,
} from '../lib/call-history';
import mascot from '../assets/freetalk-mascot.png';
import { AccountSidebar, type AccountPage } from './AccountSidebar';
import { StoreLocked, StorePage } from './StorePage';
import {
  ChatsPage,
  type ChatItem,
  type GifMessageData,
  type MessageItem,
  type MessageReaction,
} from './ChatsPage';
import { FriendsPage, type BlockedItem, type FriendItem, type PendingItem } from './FriendsPage';
import { BrandLogo } from './BrandLogo';
import { MobileNavigation } from './MobileNavigation';
import { CachedMediaImage } from './CachedMedia';
import { useMobileLayout } from '../lib/mobile-layout';
import { serviceChat, SERVICE_CHAT_ID, SERVICE_CHAT_UPDATED } from '../lib/service-chat';
import { ServiceChat, type ServiceChatCache } from './ServiceChat';
import type { PresenceStatus } from '@freetalk/protocol';

const ACCOUNT_PAGES: AccountPage[] = ['home', 'friends', 'chats', 'store', 'history'];
const NAVIGATION_STATE_KEY = 'freetalkAccountPage';
function mobileGreeting(name: string) {
  const hour = new Date().getHours();
  const greeting =
    hour >= 5 && hour < 12
      ? 'Доброе утро, {name}'
      : hour >= 12 && hour < 18
        ? 'Добрый день, {name}'
        : hour >= 18
          ? 'Добрый вечер, {name}'
          : 'Доброй ночи, {name}';
  return t(greeting, { name: `\n${name}` });
}
function isAccountPage(value: unknown): value is AccountPage {
  return typeof value === 'string' && ACCOUNT_PAGES.includes(value as AccountPage);
}

export interface CallItem {
  id: string;
  room_id: string;
  started_at: string;
  duration_seconds: number;
  participants: CallHistoryParticipant[];
}

export interface HomeSidebarState {
  chats: ChatItem[];
  friends: Array<{
    id: string;
    username: string;
    displayName: string;
    avatarUrl?: string | null;
    presence?: PresenceStatus;
  }>;
  chatsLoading: boolean;
  openChat(chatId: string): Promise<void>;
  openSavedChat(): Promise<void>;
  archiveChat(chatId: string, archived: boolean): Promise<void>;
  manageChat(chatId: string, action: 'mute' | 'pin' | 'delete' | 'block'): Promise<void>;
  createGroup(title: string, memberIds: string[]): Promise<boolean>;
}

interface MessageSnapshot {
  messages: MessageItem[];
  pinned?: MessageItem;
  hasMore: boolean;
  pageStart?: string;
  fetchedAt: number;
}
interface AccountViewSnapshot {
  page: AccountPage;
  activeChat?: string;
  chats: ChatItem[];
  friends: FriendItem[];
  pending: PendingItem[];
  blocked: BlockedItem[];
  history: CallItem[];
  messageSnapshots: Map<string, MessageSnapshot>;
  serviceSummary: Partial<ChatItem>;
  serviceChatCache: ServiceChatCache;
  sidebarFetchedAt?: number;
  historyFetchedAt?: number;
}

interface ActiveChatCall {
  roomId: string;
  participants?: Array<{ userId: string }>;
}

import type { CallDockState } from './CallDock';

export function HomeView({
  callDock,
  initialChatId,
  joinedChatId,
  callToolbarTarget,
  onRevealCallChat,
  joinedRoomId,
  user,
  busy,
  error,
  onCreateRoom,
  onJoinRoom,
  onSettings,
  onLogout,
  onClearError,
  page: controlledPage,
  onPageChange,
  onActiveChatChange,
  onSidebarStateChange,
  updateStatus,
  onInstallUpdate,
  embedded = false,
}: {
  user: AccountUser;
  busy: boolean;
  error: string;
  onCreateRoom(roomId?: string, chatId?: string, camera?: boolean): void;
  onJoinRoom(code: string, chatId?: string, camera?: boolean): void;
  callDock?: CallDockState;
  initialChatId?: string;
  joinedChatId?: string;
  callToolbarTarget?: HTMLElement | null;
  onRevealCallChat?(): void;
  joinedRoomId?: string;
  onSettings(tab?: 'profile'): void;
  onLogout(): void;
  onClearError?(): void;
  page?: AccountPage;
  onPageChange?(page: AccountPage): void;
  onActiveChatChange?(chatId?: string): void;
  onSidebarStateChange?(state: HomeSidebarState): void;
  updateStatus?: UpdateStatus;
  onInstallUpdate?(): void;
  embedded?: boolean;
}) {
  const restored = useRef(readAccountView<AccountViewSnapshot>(user.id)).current;
  const initialConversation = initialChatId ?? restored?.activeChat;
  const initialMessages = initialConversation
    ? restored?.messageSnapshots.get(initialConversation)
    : undefined;
  const isOwnAbandonedCall = (call: ActiveChatCall | null) =>
    Boolean(
      call?.participants?.length &&
      call.participants.every((participant) => participant.userId === user.id),
    );
  const [internalPage, setInternalPage] = useState<AccountPage>(
    initialChatId ? 'chats' : (restored?.page ?? 'home'),
  );
  const page = controlledPage ?? internalPage;
  const [retainSubscriptionDraft, setRetainSubscriptionDraft] = useState(false);
  const [roomCode, setRoomCode] = useState('');
  const [friends, setFriends] = useState<FriendItem[]>(restored?.friends ?? []);
  const [pending, setPending] = useState<PendingItem[]>(restored?.pending ?? []);
  const [blocked, setBlocked] = useState<BlockedItem[]>(restored?.blocked ?? []);
  const [friendsLoading, setFriendsLoading] = useState(
    !restored?.sidebarFetchedAt && controlledPage === 'friends',
  );
  const [friendsLoadError, setFriendsLoadError] = useState('');
  const [chats, setChats] = useState<ChatItem[]>(restored?.chats ?? []);
  const [serviceSummary, setServiceSummary] = useState<Partial<ChatItem>>(
    restored?.serviceSummary ?? {},
  );
  const visibleChats = useMemo(
    () => [
      { ...serviceChat(user.id), ...serviceSummary },
      ...chats.filter((chat) => chat.id !== SERVICE_CHAT_ID),
    ],
    [user.id, chats, serviceSummary],
  );
  const [activeChat, setActiveChat] = useState<string | undefined>(initialConversation);
  const [messages, setMessages] = useState<MessageItem[]>(initialMessages?.messages ?? []);
  const [pinnedMessage, setPinnedMessage] = useState<MessageItem | undefined>(
    initialMessages?.pinned,
  );
  const [chatsLoading, setChatsLoading] = useState(
    !restored?.sidebarFetchedAt && controlledPage === 'chats',
  );
  const [messagesLoading, setMessagesLoading] = useState(
    Boolean(initialConversation && !initialMessages),
  );
  const [messagesError, setMessagesError] = useState('');
  const [sentMessageVersion, setSentMessageVersion] = useState(0);
  const [hasMoreMessages, setHasMoreMessages] = useState(initialMessages?.hasMore ?? false);
  const [profileRevision, setProfileRevision] = useState(0);
  const [history, setHistory] = useState<CallItem[]>(restored?.history ?? []);
  const [historyLoading, setHistoryLoading] = useState(!restored?.historyFetchedAt);
  const [localError, setLocalError] = useState('');
  const [chatSlowMode, setChatSlowMode] = useState<{ chatId: string; until: number }>();
  const chatSendPacerRef = useRef(new ChatSendPacer());
  const mobileLayout = useMobileLayout();
  const {
    width: accountSidebarWidth,
    startResize: startAccountSidebarResize,
    resize: resizeAccountSidebar,
    finishResize: finishAccountSidebarResize,
    resizeWithKeyboard: resizeAccountSidebarWithKeyboard,
    resetWidth: resetAccountSidebarWidth,
  } = useAccountSidebarWidth();
  const activeChatRef = useRef(activeChat);
  const pageRef = useRef(page);
  pageRef.current = page;
  const messagesRequestIdRef = useRef(0);
  const messagesPageStartRef = useRef<{ chatId?: string; createdAt?: string }>({
    chatId: initialConversation,
    createdAt: initialMessages?.pageStart,
  });
  const navigationInitialized = useRef(false);
  const sidebarData = useRef(new RetainedRequest(30_000, restored?.sidebarFetchedAt));
  const historyData = useRef(new RetainedRequest(30_000, restored?.historyFetchedAt));
  const messageSnapshots = useRef(new Map<string, MessageSnapshot>(restored?.messageSnapshots));
  const messagesFetchedAt = useRef(initialMessages?.fetchedAt ?? 0);
  const startingCall = useRef(false);
  const serviceChatCache = useRef<ServiceChatCache>(restored?.serviceChatCache ?? {});
  useEffect(() => {
    const invalidate = () => {
      if (serviceChatCache.current.snapshot) serviceChatCache.current.snapshot.fetchedAt = 0;
    };
    window.addEventListener(SERVICE_CHAT_UPDATED, invalidate);
    return () => window.removeEventListener(SERVICE_CHAT_UPDATED, invalidate);
  }, []);
  useLayoutEffect(() => {
    retainAccountView<AccountViewSnapshot>(user.id, {
      page,
      activeChat,
      chats,
      friends,
      pending,
      blocked,
      history,
      messageSnapshots: messageSnapshots.current,
      serviceSummary,
      serviceChatCache: serviceChatCache.current,
      sidebarFetchedAt:
        sidebarData.current.loadedAt ??
        readAccountView<AccountViewSnapshot>(user.id)?.sidebarFetchedAt,
      historyFetchedAt:
        historyData.current.loadedAt ??
        readAccountView<AccountViewSnapshot>(user.id)?.historyFetchedAt,
    });
  }, [
    user.id,
    page,
    activeChat,
    chats,
    friends,
    pending,
    blocked,
    history,
    serviceSummary,
    restored,
  ]);
  const chatFriendOptions = useMemo(
    () =>
      friends.map((friend) => ({
        id: friend.id,
        username: friend.username,
        displayName: friend.displayName ?? friend.display_name,
        avatarUrl: friend.avatarUrl,
        presence: friend.presence,
      })),
    [friends],
  );
  useEffect(() => {
    activeChatRef.current = activeChat;
  }, [activeChat]);

  // Save the visible conversation before another navigation can occur.
  useLayoutEffect(() => {
    if (
      !activeChat ||
      activeChat === SERVICE_CHAT_ID ||
      messagesLoading ||
      messagesError ||
      !messagesFetchedAt.current
    )
      return;
    const retained = messages.slice(-200);
    const trimmed = retained.length !== messages.length;
    const cache = messageSnapshots.current;
    cache.delete(activeChat);
    cache.set(activeChat, {
      messages: retained,
      pinned: pinnedMessage,
      hasMore: trimmed || hasMoreMessages,
      pageStart: trimmed ? retained[0]?.created_at : messagesPageStartRef.current.createdAt,
      fetchedAt: messagesFetchedAt.current,
    });
    while (cache.size > 8) cache.delete(cache.keys().next().value!);
  }, [activeChat, messages, pinnedMessage, hasMoreMessages, messagesLoading, messagesError]);

  // The parent owns the call surface. Synchronize the selected conversation
  // before paint so returning to its chat never paints a chat-only frame.
  useLayoutEffect(() => {
    onActiveChatChange?.(activeChat);
    return () => onActiveChatChange?.(undefined);
  }, [activeChat, onActiveChatChange]);

  useEffect(() => {
    if (!navigationInitialized.current) {
      if (!isAccountPage(window.history.state?.[NAVIGATION_STATE_KEY])) {
        window.history.replaceState({ ...window.history.state, [NAVIGATION_STATE_KEY]: page }, '');
      }
      navigationInitialized.current = true;
    }

    const handleHistoryNavigation = (event: PopStateEvent) => {
      const next = event.state?.[NAVIGATION_STATE_KEY];
      if (!isAccountPage(next)) return;
      // Opening a mobile chat adds a history entry without changing the account
      // page. Returning from that entry must only close the chat; marking the
      // already active chat page as loading leaves its list in a permanent
      // skeleton because the page itself did not change and will not reload.
      if (next === page) return;
      setInternalPage(next);
      onPageChange?.(next);
    };

    window.addEventListener('popstate', handleHistoryNavigation);
    return () => window.removeEventListener('popstate', handleHistoryNavigation);
  }, [onPageChange, page]);

  useEffect(() => {
    let callStatusRevision = 0;
    const refreshGroupCallStatus = () => {
      const revision = ++callStatusRevision;
      void accountClient
        .request<{ chats: ChatItem[] }>('/v1/chats')
        .then(({ chats }) => {
          if (revision !== callStatusRevision) return;
          const activeGroups = new Set(
            chats.filter((chat) => chat.hasActiveGroupCall).map((chat) => chat.id),
          );
          setChats((current) =>
            current.map((chat) =>
              chat.type === 'group'
                ? { ...chat, hasActiveGroupCall: activeGroups.has(chat.id) }
                : chat,
            ),
          );
        })
        .catch(() => undefined);
    };
    const realtime = new ChatRealtimeClient(
      (event) => {
        if (
          'chatId' in event &&
          (event.type.startsWith('message-') ||
            event.type === 'history-cleared' ||
            event.type === 'chat-removed' ||
            event.type === 'retention-changed')
        ) {
          messageSnapshots.current.delete(event.chatId);
        }
        if (event.type === 'message-created' && event.chatId === SERVICE_CHAT_ID) {
          setServiceSummary((current) => ({
            ...current,
            lastMessage: event.message.body,
            lastMessageAt: event.message.created_at,
            unreadCount:
              event.message.sender_id === user.id ||
              (pageRef.current === 'chats' && activeChatRef.current === SERVICE_CHAT_ID)
                ? (current.unreadCount ?? 0)
                : (current.unreadCount ?? 0) + 1,
          }));
          window.dispatchEvent(new Event(SERVICE_CHAT_UPDATED));
          return;
        }
        if (event.type === 'friends-updated') {
          void accountClient
            .request<{ friends: FriendItem[]; pending: PendingItem[]; blocked: BlockedItem[] }>(
              '/v1/friends',
            )
            .then((result) => {
              setFriends(result.friends);
              setPending(result.pending);
              setBlocked(result.blocked);
            })
            .catch(() => undefined);
        } else if (event.type === 'message-created') {
          setChats((current) =>
            promoteChat(current, event.chatId, event.message).map((chat) =>
              chat.id === event.chatId &&
              activeChatRef.current !== event.chatId &&
              event.message.sender_id !== user.id
                ? { ...chat, unreadCount: (chat.unreadCount ?? 0) + 1 }
                : chat,
            ),
          );
          if (activeChatRef.current === event.chatId)
            setMessages((current) => appendMessage(current, event.message));
        } else if (event.type === 'message-updated') {
          if (
            typeof event.metadata?.roomId === 'string' &&
            typeof event.metadata.ended === 'boolean'
          ) {
            refreshGroupCallStatus();
          }
          if (activeChatRef.current === event.chatId)
            setMessages((current) =>
              current.map((message) =>
                message.id === event.messageId
                  ? {
                      ...message,
                      ...(event.body === undefined ? {} : { body: event.body }),
                      ...(event.editedAt === undefined ? {} : { edited_at: event.editedAt }),
                      ...(event.metadata === undefined
                        ? {}
                        : { metadata: { ...message.metadata, ...event.metadata } }),
                    }
                  : message,
              ),
            );
        } else if (event.type === 'message-reactions-updated') {
          if (activeChatRef.current === event.chatId)
            setMessages((current) =>
              current.map((message) =>
                message.id === event.messageId
                  ? { ...message, reactions: event.reactions as MessageReaction[] }
                  : message,
              ),
            );
        } else if (event.type === 'message-pin-updated') {
          if (activeChatRef.current === event.chatId) {
            setMessages((current) =>
              current.map((message) =>
                message.id === event.messageId
                  ? { ...message, pinned_at: event.pinnedAt, pinned_by: event.pinnedBy }
                  : message,
              ),
            );
            if (event.pinnedMessage !== undefined)
              setPinnedMessage((event.pinnedMessage as MessageItem | null) ?? undefined);
          }
        } else if (event.type === 'message-deleted') {
          if (activeChatRef.current === event.chatId) {
            setMessages((current) => removeMessageAndMarkReplies(current, event.messageId));
            if (event.pinnedMessage !== undefined)
              setPinnedMessage((event.pinnedMessage as MessageItem | null) ?? undefined);
          }
          setChats((current) =>
            current.map((chat) =>
              chat.id === event.chatId ? chatWithLatestMessage(chat, event.latestMessage) : chat,
            ),
          );
        } else if (event.type === 'history-cleared') {
          if (activeChatRef.current === event.chatId) {
            messagesPageStartRef.current = { chatId: event.chatId };
            setMessages([]);
            setPinnedMessage(undefined);
            setHasMoreMessages(false);
          }
          setChats((current) =>
            current.map((chat) =>
              chat.id === event.chatId
                ? { ...chat, lastMessage: null, lastMessageAt: null, lastMessageKind: null }
                : chat,
            ),
          );
        } else if (event.type === 'chat-removed') {
          void clearChatImageCache(user.id);
          setChats((current) => current.filter((chat) => chat.id !== event.chatId));
          if (activeChatRef.current === event.chatId) {
            activeChatRef.current = undefined;
            messagesRequestIdRef.current += 1;
            messagesPageStartRef.current = {};
            setActiveChat(undefined);
            setMessages([]);
            setPinnedMessage(undefined);
            setHasMoreMessages(false);
          }
        } else if (event.type === 'retention-changed') {
          setChats((current) =>
            current.map((chat) =>
              chat.id === event.chatId ? { ...chat, retentionHours: event.retentionHours } : chat,
            ),
          );
        } else if (event.type === 'profile-updated') {
          setProfileRevision((revision) => revision + 1);
          void accountClient
            .request<{
              profile: { displayName: string; username: string; avatarUrl: string | null };
            }>(`/v1/users/${event.userId}/profile`)
            .then(async ({ profile }) => {
              await warmAccountMediaCache(user.id, collectAccountMediaUrls(profile), 4_000);
              setMessages((current) =>
                current.map((message) =>
                  message.sender_id === event.userId
                    ? {
                        ...message,
                        display_name: profile.displayName,
                        username: profile.username,
                        avatar_url: profile.avatarUrl,
                      }
                    : message,
                ),
              );
              setHistory((current) =>
                current.map((call) => ({
                  ...call,
                  participants: call.participants.map((participant) =>
                    participant.userId === event.userId
                      ? {
                          ...participant,
                          displayName: profile.displayName,
                          avatarUrl: profile.avatarUrl,
                        }
                      : participant,
                  ),
                })),
              );
            })
            .catch(() => {
              // Lists below still refresh; inaccessible profiles stay unchanged.
            });
          void Promise.all([
            accountClient.request<{ chats: ChatItem[] }>('/v1/chats'),
            accountClient.request<{
              friends: FriendItem[];
              pending: PendingItem[];
              blocked: BlockedItem[];
            }>('/v1/friends'),
          ])
            .then(([chatResult, friendResult]) => {
              setChats((current) =>
                chatResult.chats.map((chat) => ({
                  ...chat,
                  unreadCount: current.find((item) => item.id === chat.id)?.unreadCount,
                })),
              );
              setFriends(friendResult.friends);
              setPending(friendResult.pending);
              setBlocked(friendResult.blocked);
              const snapshot = readAccountView<AccountViewSnapshot>(user.id);
              if (snapshot) snapshot.sidebarFetchedAt = Date.now();
            })
            .catch(() => {
              // The next normal page refresh will retry without interrupting realtime chat.
            });
        } else if (event.type === 'chat-updated') {
          void accountClient
            .request<{ chats: ChatItem[] }>('/v1/chats')
            .then((result) => setChats(result.chats))
            .catch(() => undefined);
          setChats((current) =>
            current.map((chat) =>
              chat.id === event.chatId
                ? {
                    ...chat,
                    ...(event.title !== undefined ? { title: event.title } : {}),
                    ...(event.avatarUrl !== undefined ? { avatarUrl: event.avatarUrl } : {}),
                    ...(event.avatarPositionX !== undefined
                      ? { avatarPositionX: event.avatarPositionX }
                      : {}),
                    ...(event.avatarPositionY !== undefined
                      ? { avatarPositionY: event.avatarPositionY }
                      : {}),
                    ...(event.avatarScale !== undefined ? { avatarScale: event.avatarScale } : {}),
                  }
                : chat,
            ),
          );
        } else if (event.type === 'presence-updated') {
          setFriends((current) =>
            current.map((friend) =>
              friend.id === event.userId ? { ...friend, presence: event.status } : friend,
            ),
          );
          setPending((current) =>
            current.map((friend) =>
              (friend.profile_id ?? friend.id) === event.userId
                ? { ...friend, presence: event.status }
                : friend,
            ),
          );
          setBlocked((current) =>
            current.map((friend) =>
              friend.id === event.userId ? { ...friend, presence: event.status } : friend,
            ),
          );
          setChats((current) =>
            current.map((chat) => ({
              ...chat,
              members: chat.members.map((member) =>
                member.id === event.userId ? { ...member, presence: event.status } : member,
              ),
            })),
          );
        }
      },
      undefined,
      () => {
        // Reconnect may have missed edits/deletions in a previously open chat.
        messageSnapshots.current.clear();
        if (serviceChatCache.current.snapshot) serviceChatCache.current.snapshot.fetchedAt = 0;
        refreshGroupCallStatus();
        // The end event can arrive while leaving the call remounts this view.
        // Repair visible call cards after subscription is authenticated, without
        // resetting pagination, the draft or the message loading state.
        const chatId = activeChatRef.current;
        if (!chatId || chatId === SERVICE_CHAT_ID) return;
        void accountClient
          .request<{ messages: MessageItem[] }>(`/v1/chats/${chatId}/messages`)
          .then(({ messages: snapshot }) => {
            if (activeChatRef.current !== chatId) return;
            const calls = new Map(
              snapshot
                .filter((message) => message.kind === 'call')
                .map((message) => [message.id, message]),
            );
            setMessages((current) =>
              current.map((message) => {
                const fresh = calls.get(message.id);
                if (message.kind !== 'call' || !fresh || message.metadata?.ended === true)
                  return message;
                return { ...message, metadata: { ...message.metadata, ...fresh.metadata } };
              }),
            );
          })
          .catch(() => undefined);
      },
    );
    realtime.start();
    return () => realtime.stop();
  }, [user.id]);

  const navigatePage = useCallback(
    (next: AccountPage) => {
      if (next === page) return;
      if (next !== 'store') setRetainSubscriptionDraft(false);
      window.history.pushState({ ...window.history.state, [NAVIGATION_STATE_KEY]: next }, '');
      setInternalPage(next);
      onPageChange?.(next);
    },
    [page, onPageChange],
  );

  useEffect(
    () =>
      subscribeSubscriptionStoreRequest(() => {
        if (page === 'chats') setRetainSubscriptionDraft(true);
        navigatePage('store');
      }),
    [page, navigatePage],
  );

  const loadPage = useCallback(
    async (next: AccountPage, force = true) => {
      const sidebar = sidebarData.current;
      const historyResource = historyData.current;
      const sidebarRequest = sidebar
        .run(async () => {
          if (!sidebar.loaded) {
            setChatsLoading(true);
            setFriendsLoading(true);
          }
          setFriendsLoadError('');
          try {
            const [chatResult, friendResult] = await Promise.all([
              accountClient.request<{ chats: ChatItem[] }>('/v1/chats'),
              accountClient.request<{
                friends: FriendItem[];
                pending: PendingItem[];
                blocked: BlockedItem[];
              }>('/v1/friends'),
            ]);
            setChats(chatResult.chats);
            setFriends(friendResult.friends);
            setPending(friendResult.pending);
            setBlocked(friendResult.blocked);
            const snapshot = readAccountView<AccountViewSnapshot>(user.id);
            if (snapshot) snapshot.sidebarFetchedAt = Date.now();
          } finally {
            setChatsLoading(false);
            setFriendsLoading(false);
          }
        }, force)
        .catch((caught: unknown) => {
          const message = caught instanceof Error ? caught.message : 'Не удалось загрузить чаты';
          if (!sidebar.loaded) setFriendsLoadError(message);
          if (sidebar.loaded || next !== 'friends') setLocalError(message);
        });

      const historyRequest =
        next === 'home' || next === 'history'
          ? historyResource
              .run(async () => {
                if (!historyResource.loaded) setHistoryLoading(true);
                try {
                  const result = await accountClient.request<{ calls: CallItem[] }>('/v1/history');
                  setHistory(
                    result.calls.filter((call) => hasConversationParticipants(call.participants)),
                  );
                  const snapshot = readAccountView<AccountViewSnapshot>(user.id);
                  if (snapshot) snapshot.historyFetchedAt = Date.now();
                } finally {
                  setHistoryLoading(false);
                }
              }, force)
              .catch((caught: unknown) => {
                setLocalError(caught instanceof Error ? caught.message : 'Ошибка загрузки');
              })
          : undefined;
      await Promise.all([sidebarRequest, historyRequest]);
    },
    [user.id],
  );

  useEffect(() => {
    void loadPage(page, false);
  }, [loadPage, page]);

  useEffect(() => {
    if (page === 'chats' && activeChat === SERVICE_CHAT_ID)
      setServiceSummary((current) =>
        current.unreadCount ? { ...current, unreadCount: 0 } : current,
      );
  }, [page, activeChat]);

  const loadChatMessages = useCallback(async (chatId: string, silent = false) => {
    if (chatId === SERVICE_CHAT_ID) {
      setMessagesLoading(false);
      setMessagesError('');
      return true;
    }
    const requestId = ++messagesRequestIdRef.current;
    if (!silent) {
      setMessagesLoading(true);
      setMessagesError('');
    }
    try {
      const result = await accountClient.chatHistory<{
        messages: MessageItem[];
        hasMore?: boolean;
        pinnedMessage?: MessageItem | null;
      }>(chatId);
      if (requestId !== messagesRequestIdRef.current || activeChatRef.current !== chatId)
        return false;
      messagesFetchedAt.current = Date.now();
      setMessages(result.messages);
      setPinnedMessage(result.pinnedMessage ?? undefined);
      setHasMoreMessages(Boolean(result.hasMore));
      messagesPageStartRef.current = {
        chatId,
        createdAt: result.messages[0]?.created_at,
      };
      return true;
    } catch (caught) {
      if (!silent && requestId === messagesRequestIdRef.current && activeChatRef.current === chatId)
        setMessagesError(caught instanceof Error ? caught.message : 'Не удалось открыть чат');
      return false;
    } finally {
      if (!silent && requestId === messagesRequestIdRef.current) setMessagesLoading(false);
    }
  }, []);

  const openChat = useCallback(
    async (chatId: string) => {
      if (activeChatRef.current === chatId) return;
      messagesRequestIdRef.current += 1;
      activeChatRef.current = chatId;
      messagesPageStartRef.current = { chatId };
      setActiveChat(chatId);
      if (chatId === SERVICE_CHAT_ID)
        setServiceSummary((current) => ({ ...current, unreadCount: 0 }));
      setChats((current) =>
        current.map((chat) => (chat.id === chatId ? { ...chat, unreadCount: 0 } : chat)),
      );
      const snapshot = messageSnapshots.current.get(chatId);
      messagesFetchedAt.current = snapshot?.fetchedAt ?? 0;
      setMessagesError('');
      if (snapshot) {
        setMessages(
          snapshot.messages.filter(
            (message) => !message.expires_at || Date.parse(message.expires_at) > Date.now(),
          ),
        );
        setPinnedMessage(snapshot.pinned);
        setHasMoreMessages(snapshot.hasMore);
        setMessagesLoading(false);
        messagesPageStartRef.current = { chatId, createdAt: snapshot.pageStart };
        if (Date.now() - snapshot.fetchedAt >= 30_000) await loadChatMessages(chatId, true);
        return;
      }
      setMessages([]);
      setPinnedMessage(undefined);
      setHasMoreMessages(false);
      await loadChatMessages(chatId);
    },
    [loadChatMessages],
  );

  const savedChatRequest = useRef<Promise<void> | undefined>(undefined);
  const openSavedChat = useCallback(async () => {
    if (savedChatRequest.current) return savedChatRequest.current;
    const existing = chats.find((chat) => chat.isSaved);
    if (existing) {
      navigatePage('chats');
      await openChat(existing.id);
      return;
    }
    const request = (async () => {
      try {
        const { chat } = await accountClient.request<{ chat: { id: string } }>('/v1/chats/saved', {
          method: 'POST',
        });
        const result = await accountClient.request<{ chats: ChatItem[] }>('/v1/chats');
        setChats(result.chats);
        navigatePage('chats');
        await openChat(chat.id);
      } catch (caught) {
        setLocalError(caught instanceof Error ? caught.message : t('Не удалось открыть избранное'));
      }
    })();
    savedChatRequest.current = request;
    try {
      await request;
    } finally {
      savedChatRequest.current = undefined;
    }
  }, [chats, navigatePage, openChat]);

  const archiveRequests = useRef(new Set<string>());
  const manageChat = useCallback(
    async (chatId: string, action: 'mute' | 'pin' | 'delete' | 'block') => {
      const chat = chats.find((item) => item.id === chatId);
      if (!chat || chat.isSaved || chatId === SERVICE_CHAT_ID) return;
      if (action === 'mute' || action === 'pin') {
        const key = action === 'mute' ? 'muted' : 'pinned';
        const value = !chat[key];
        await accountClient.request(`/v1/chats/${chatId}/preferences`, {
          method: 'PATCH',
          body: JSON.stringify({ [key]: value }),
        });
        setChats((current) =>
          current.map((item) => (item.id === chatId ? { ...item, [key]: value } : item)),
        );
        return;
      }
      if (action === 'block') {
        const other = chat.members.find((member) => member.id !== user.id);
        if (chat.type !== 'direct' || !other) return;
        await accountClient.request(`/v1/blocks/${other.id}`, { method: 'POST' });
      } else if (chat.type === 'group') {
        await accountClient.request(`/v1/chats/${chatId}/members/me`, { method: 'DELETE' });
      } else await accountClient.request(`/v1/chats/${chatId}`, { method: 'DELETE' });
      messageSnapshots.current.delete(chatId);
      setChats((current) => current.filter((item) => item.id !== chatId));
      if (activeChatRef.current === chatId) {
        activeChatRef.current = undefined;
        messagesRequestIdRef.current += 1;
        setActiveChat(undefined);
        setMessages([]);
        setPinnedMessage(undefined);
        setHasMoreMessages(false);
      }
    },
    [chats, user.id],
  );
  const archiveChat = useCallback(async (chatId: string, archived: boolean) => {
    if (archiveRequests.current.has(chatId) || chatId === SERVICE_CHAT_ID) return;
    archiveRequests.current.add(chatId);
    try {
      await accountClient.request(`/v1/chats/${chatId}/archive`, {
        method: 'PATCH',
        body: JSON.stringify({ archived }),
      });
      setChats((current) =>
        current.map((chat) => (chat.id === chatId ? { ...chat, archived } : chat)),
      );
    } catch (caught) {
      setLocalError(caught instanceof Error ? caught.message : t('Не удалось изменить архив'));
    } finally {
      archiveRequests.current.delete(chatId);
    }
  }, []);

  const initialMessagesLoaded = useRef(Boolean(initialMessages));
  useEffect(() => {
    if (initialChatId && initialChatId !== activeChatRef.current) {
      initialMessagesLoaded.current = true;
      void openChat(initialChatId);
    } else if (!initialMessagesLoaded.current && activeChatRef.current) {
      initialMessagesLoaded.current = true;
      void loadChatMessages(activeChatRef.current);
    }
  }, [initialChatId, openChat, loadChatMessages]);

  const loadOlderMessages = async () => {
    if (!activeChat || !hasMoreMessages) return;
    const chatId = activeChat;
    const pageStart = messagesPageStartRef.current;
    if (pageStart.chatId !== chatId || !pageStart.createdAt) return;
    try {
      const before = encodeURIComponent(pageStart.createdAt);
      const result = await accountClient.request<{ messages: MessageItem[]; hasMore: boolean }>(
        `/v1/chats/${chatId}/messages?before=${before}`,
      );
      if (activeChatRef.current !== chatId) return;
      if (result.messages[0]) {
        messagesPageStartRef.current = {
          chatId,
          createdAt: result.messages[0].created_at,
        };
      }
      setMessages((current) => {
        const known = new Set(current.map((message) => message.id));
        return [...result.messages.filter((message) => !known.has(message.id)), ...current];
      });
      setHasMoreMessages(result.hasMore);
    } catch (caught) {
      setLocalError(caught instanceof Error ? caught.message : 'Не удалось загрузить историю');
    }
  };

  const sendMessage = async (body: string, replyToMessageId?: string) => {
    if (!activeChat || !body.trim()) return false;
    const chatId = activeChat;
    const pacing = chatSendPacerRef.current.check(chatId);
    if (pacing.limited) {
      setChatSlowMode({ chatId, until: pacing.blockedUntil });
      return false;
    }
    try {
      const result = await accountClient.request<{ message: MessageItem }>(
        `/v1/chats/${chatId}/messages`,
        {
          method: 'POST',
          body: JSON.stringify({ body, replyToMessageId }),
        },
      );
      if (activeChatRef.current === chatId)
        setMessages((current) => appendMessage(current, result.message));
      setChats((current) => promoteChat(current, chatId, result.message));
      setSentMessageVersion((version) => version + 1);
      return true;
    } catch (caught) {
      if (caught instanceof ApiError && caught.code === 'CHAT_SLOW_MODE') {
        const retryAfter = Number(caught.details.retryAfterSeconds);
        setChatSlowMode({
          chatId,
          until: Date.now() + (Number.isFinite(retryAfter) ? Math.max(1, retryAfter) : 30) * 1_000,
        });
        return false;
      }
      setLocalError(caught instanceof Error ? caught.message : 'Не удалось отправить сообщение');
      return false;
    }
  };

  const sendImage = async (
    dataUrl: string,
    caption: string,
    thumbnailDataUrl: string,
    replyToMessageId?: string,
  ) => {
    if (!activeChat) return false;
    const chatId = activeChat;
    const pacing = chatSendPacerRef.current.check(chatId);
    if (pacing.limited) {
      setChatSlowMode({ chatId, until: pacing.blockedUntil });
      return false;
    }
    try {
      const result = await accountClient.uploadChatImage<MessageItem>(
        chatId,
        dataUrl,
        caption,
        thumbnailDataUrl,
        replyToMessageId,
      );
      seedChatImageCache(
        user.id,
        result.message.id,
        'full',
        dataUrlToBlob(dataUrl),
        result.message.expires_at,
      );
      seedChatImageCache(
        user.id,
        result.message.id,
        'thumbnail',
        dataUrlToBlob(thumbnailDataUrl),
        result.message.expires_at,
      );
      if (activeChatRef.current === chatId)
        setMessages((current) => appendMessage(current, result.message));
      setChats((current) => promoteChat(current, chatId, result.message));
      setSentMessageVersion((version) => version + 1);
      return true;
    } catch (caught) {
      if (caught instanceof ApiError && caught.code === 'CHAT_SLOW_MODE') {
        const retryAfter = Number(caught.details.retryAfterSeconds);
        setChatSlowMode({
          chatId,
          until: Date.now() + (Number.isFinite(retryAfter) ? Math.max(1, retryAfter) : 30) * 1_000,
        });
        return false;
      }
      setLocalError(caught instanceof Error ? caught.message : 'Не удалось отправить фотографию');
      return false;
    }
  };

  const sendFile = async (
    file: File,
    caption: string,
    replyToMessageId?: string,
    onProgress?: (sent: number, total: number) => void,
  ) => {
    if (!activeChat) return false;
    const chatId = activeChat;
    const pacing = chatSendPacerRef.current.check(chatId);
    if (pacing.limited) {
      setChatSlowMode({ chatId, until: pacing.blockedUntil });
      return false;
    }
    try {
      const result = await accountClient.uploadChatFile<MessageItem>(
        chatId,
        file,
        caption,
        replyToMessageId,
        onProgress,
      );
      if (activeChatRef.current === chatId)
        setMessages((current) => appendMessage(current, result.message));
      setChats((current) => promoteChat(current, chatId, result.message));
      setSentMessageVersion((version) => version + 1);
      return true;
    } catch (caught) {
      if (caught instanceof ApiError && caught.code === 'CHAT_SLOW_MODE') {
        const retryAfter = Number(caught.details.retryAfterSeconds);
        setChatSlowMode({
          chatId,
          until: Date.now() + (Number.isFinite(retryAfter) ? Math.max(1, retryAfter) : 30) * 1_000,
        });
        return false;
      }
      setLocalError(caught instanceof Error ? caught.message : 'Не удалось отправить файл');
      return false;
    }
  };

  const sendGif = async (input: GifMessageData | File, replyToMessageId?: string) => {
    if (!activeChat) return false;
    const chatId = activeChat;
    const pacing = chatSendPacerRef.current.check(chatId);
    if (pacing.limited) {
      setChatSlowMode({ chatId, until: pacing.blockedUntil });
      return false;
    }
    try {
      const gif = input instanceof File ? await uploadPrivateGif(input, user.id) : input;
      const result = await accountClient.request<{ message: MessageItem }>(
        `/v1/chats/${chatId}/gifs`,
        {
          method: 'POST',
          body: JSON.stringify(
            gif.assetId ? { assetId: gif.assetId, replyToMessageId } : { ...gif, replyToMessageId },
          ),
        },
      );
      if (activeChatRef.current === chatId)
        setMessages((current) => appendMessage(current, result.message));
      setChats((current) => promoteChat(current, chatId, result.message));
      setSentMessageVersion((version) => version + 1);
      return true;
    } catch (caught) {
      if (caught instanceof ApiError && caught.code === 'CHAT_SLOW_MODE') {
        const retryAfter = Number(caught.details.retryAfterSeconds);
        setChatSlowMode({
          chatId,
          until: Date.now() + (Number.isFinite(retryAfter) ? Math.max(1, retryAfter) : 30) * 1_000,
        });
        return false;
      }
      throw caught instanceof Error ? caught : new Error('Не удалось отправить GIF');
    }
  };

  const reactToMessage = async (messageId: string, emoji: string, remove = false) => {
    if (!activeChat) return false;
    const chatId = activeChat;
    try {
      const result = await accountClient
        .request<{ reactions: MessageReaction[] }>(`/v1/messages/${messageId}/reactions`, {
          method: 'PUT',
          body: JSON.stringify({ emoji, remove }),
        })
        .catch((caught: unknown) => {
          if (!(
            caught instanceof ApiError &&
            caught.status === 404 &&
            caught.code === 'REQUEST_FAILED'
          ))
            throw caught;
          return accountClient.request<{ reactions: MessageReaction[] }>(
            `/v1/messages/${messageId}/reaction`,
            { method: 'PUT', body: JSON.stringify({ emoji: remove ? null : emoji }) },
          );
        });
      if (activeChatRef.current === chatId)
        setMessages((current) =>
          current.map((message) =>
            message.id === messageId ? { ...message, reactions: result.reactions } : message,
          ),
        );
      return true;
    } catch (caught) {
      setLocalError(
        caught instanceof ApiError && caught.code === 'REACTION_LIMIT_REACHED'
          ? t('На сообщение можно поставить до трёх реакций.')
          : caught instanceof Error
            ? caught.message
            : 'Не удалось поставить реакцию',
      );
      return false;
    }
  };

  const pinMessage = async (messageId: string, pinned: boolean) => {
    if (!activeChat) return false;
    const chatId = activeChat;
    try {
      const result = await accountClient.request<{
        pinnedAt: string | null;
        pinnedBy: string | null;
        pinnedMessage?: MessageItem | null;
      }>(`/v1/messages/${messageId}/pin`, {
        method: 'PUT',
        body: JSON.stringify({ pinned }),
      });
      if (activeChatRef.current === chatId)
        setMessages((current) =>
          current.map((message) =>
            message.id === messageId
              ? { ...message, pinned_at: result.pinnedAt, pinned_by: result.pinnedBy }
              : message,
          ),
        );
      if (activeChatRef.current === chatId && result.pinnedMessage !== undefined)
        setPinnedMessage(result.pinnedMessage ?? undefined);
      return true;
    } catch (caught) {
      setLocalError(caught instanceof Error ? caught.message : 'Не удалось закрепить сообщение');
      return false;
    }
  };

  const deleteMessage = async (messageId: string) => {
    if (!activeChat) return false;
    const chatId = activeChat;
    try {
      await accountClient.request(`/v1/messages/${messageId}`, { method: 'DELETE' });
      if (activeChatRef.current === chatId)
        setMessages((current) => removeMessageAndMarkReplies(current, messageId));
      return true;
    } catch (caught) {
      setLocalError(caught instanceof Error ? caught.message : 'Не удалось удалить сообщение');
      return false;
    }
  };

  const editMessage = async (messageId: string, body: string) => {
    if (!activeChat) return false;
    const chatId = activeChat;
    try {
      const result = await accountClient.request<{ body: string; editedAt: string }>(
        `/v1/messages/${messageId}`,
        { method: 'PATCH', body: JSON.stringify({ body }) },
      );
      if (activeChatRef.current === chatId)
        setMessages((current) =>
          current.map((message) =>
            message.id === messageId
              ? { ...message, body: result.body, edited_at: result.editedAt }
              : message,
          ),
        );
      return true;
    } catch (caught) {
      setLocalError(caught instanceof Error ? caught.message : 'Не удалось изменить сообщение');
      return false;
    }
  };

  const forwardMessage = async (messageId: string, targetChatId: string) => {
    try {
      const result = await accountClient.request<{ message: MessageItem }>(
        `/v1/chats/${targetChatId}/messages/forward`,
        { method: 'POST', body: JSON.stringify({ sourceMessageId: messageId }) },
      );
      if (activeChatRef.current === targetChatId)
        setMessages((current) => appendMessage(current, result.message));
      setChats((current) => promoteChat(current, targetChatId, result.message));
      return true;
    } catch (caught) {
      setLocalError(caught instanceof Error ? caught.message : 'Не удалось переслать сообщение');
      return false;
    }
  };

  const revealMessage = async (messageId: string) => {
    if (!activeChat) return false;
    const chatId = activeChat;
    if (messages.some((message) => message.id === messageId)) return true;
    try {
      const result = await accountClient.request<{ message: MessageItem }>(
        `/v1/chats/${chatId}/messages/${messageId}`,
      );
      if (activeChatRef.current !== chatId) return false;
      setMessages((current) => appendMessage(current, result.message));
      return true;
    } catch (caught) {
      setLocalError(caught instanceof Error ? caught.message : 'Сообщение больше недоступно');
      return false;
    }
  };

  const startDirectChat = async (friendId: string) => {
    try {
      const result = await accountClient.request<{ chat: { id: string } }>('/v1/chats', {
        method: 'POST',
        body: JSON.stringify({ type: 'direct', memberIds: [friendId] }),
      });
      navigatePage('chats');
      await loadPage('chats');
      await openChat(result.chat.id);
    } catch (caught) {
      // If creation raced with an already existing/archived direct chat, recover
      // the conversation instead of leaving the user behind a generic API error.
      try {
        const snapshot = await accountClient.request<{ chats: ChatItem[] }>('/v1/chats');
        const existing = snapshot.chats.find(
          (chat) => chat.type === 'direct' && chat.members.some((member) => member.id === friendId),
        );
        if (existing) {
          setChats(snapshot.chats);
          navigatePage('chats');
          await openChat(existing.id);
          return;
        }
      } catch {
        // Preserve the original, more useful creation error below.
      }
      setLocalError(caught instanceof Error ? caught.message : 'Не удалось создать чат');
    }
  };

  const startDirectCall = async (friendId: string) => {
    if (busy || startingCall.current) return;
    if (joinedRoomId) {
      onJoinRoom('');
      return;
    }
    let directChatId: string | undefined;
    startingCall.current = true;
    try {
      const result = await accountClient.request<{ chat: { id: string } }>('/v1/chats', {
        method: 'POST',
        body: JSON.stringify({ type: 'direct', memberIds: [friendId] }),
      });
      directChatId = result.chat.id;
      const roomId = generateRoomCode();
      const existing = await accountClient.request<{ call: ActiveChatCall | null }>(
        `/v1/chats/${result.chat.id}/active-call`,
      );
      if (existing.call && !isOwnAbandonedCall(existing.call)) {
        onJoinRoom(existing.call.roomId, result.chat.id);
        return;
      }
      await accountClient.request(`/v1/chats/${result.chat.id}/calls`, {
        method: 'POST',
        body: JSON.stringify({ roomId }),
      });
      onCreateRoom(roomId, result.chat.id);
    } catch (caught) {
      if (directChatId) {
        try {
          const recovered = await accountClient.request<{ call: ActiveChatCall | null }>(
            `/v1/chats/${directChatId}/active-call`,
          );
          if (recovered.call && !isOwnAbandonedCall(recovered.call)) {
            onJoinRoom(recovered.call.roomId, directChatId);
            return;
          }
        } catch {
          // Keep the original call error when recovery is unavailable.
        }
      }
      setLocalError(caught instanceof Error ? caught.message : 'Не удалось начать звонок');
    } finally {
      startingCall.current = false;
    }
  };

  const createGroup = useCallback(
    async (title: string, memberIds: string[]) => {
      if (!title.trim() || !memberIds.length) return false;
      try {
        const result = await accountClient.request<{ chat: { id: string } }>('/v1/chats', {
          method: 'POST',
          body: JSON.stringify({ type: 'group', title, memberIds }),
        });
        await loadPage('chats');
        await openChat(result.chat.id);
        return true;
      } catch (caught) {
        setLocalError(caught instanceof Error ? caught.message : 'Не удалось создать группу');
        return false;
      }
    },
    [loadPage, openChat],
  );

  useEffect(() => {
    onSidebarStateChange?.({
      chats: visibleChats,
      friends: chatFriendOptions,
      chatsLoading,
      openChat,
      openSavedChat,
      archiveChat,
      manageChat,
      createGroup,
    });
  }, [
    chatFriendOptions,
    visibleChats,
    chatsLoading,
    createGroup,
    onSidebarStateChange,
    openChat,
    openSavedChat,
    archiveChat,
    manageChat,
  ]);

  const createInvite = async () => {
    if (!activeChat) return;
    try {
      const result = await accountClient.request<{ invite: { token: string } }>(
        `/v1/chats/${activeChat}/invites`,
        { method: 'POST', body: JSON.stringify({ expiresInHours: 24, maxUses: 25 }) },
      );
      await navigator.clipboard.writeText(`freetalk://chat/${result.invite.token}`);
      setLocalError('Ссылка-приглашение скопирована');
    } catch (caught) {
      setLocalError(caught instanceof Error ? caught.message : 'Не удалось создать приглашение');
    }
  };

  const updateGroupAvatar = async (
    chatId: string,
    title: string,
    dataUrl: string | undefined,
    positionX: number,
    positionY: number,
    scale: number,
  ) => {
    try {
      const currentChat = chats.find((chat) => chat.id === chatId);
      const trimmedTitle = title.trim();
      const titleChanged = trimmedTitle !== (currentChat?.title ?? '').trim();
      const avatarChanged = Boolean(dataUrl || currentChat?.avatarUrl);
      if (titleChanged) await accountClient.updateGroupTitle(chatId, trimmedTitle);
      const result = avatarChanged
        ? await accountClient.updateGroupAvatar(chatId, dataUrl, positionX, positionY, scale)
        : undefined;
      if (result) await warmAccountMediaCache(user.id, collectAccountMediaUrls(result), 4_000);
      setChats((current) =>
        current.map((chat) =>
          chat.id === chatId
            ? {
                ...chat,
                title: trimmedTitle,
                ...(result
                  ? {
                      avatarUrl: result.avatarUrl,
                      avatarPositionX: result.avatarPositionX,
                      avatarPositionY: result.avatarPositionY,
                      avatarScale: result.avatarScale,
                    }
                  : {}),
              }
            : chat,
        ),
      );
      setLocalError('Группа сохранена');
      return true;
    } catch (caught) {
      setLocalError(caught instanceof Error ? caught.message : 'Не удалось сохранить группу');
      return false;
    }
  };

  const joinInvite = async (rawToken: string) => {
    const token = rawToken.replace(/^freetalk:\/\/chat\//, '').trim();
    if (!token) return false;
    try {
      const result = await accountClient.request<{ chatId: string }>(
        `/v1/chat-invites/${token}/join`,
        { method: 'POST' },
      );
      navigatePage('chats');
      await loadPage('chats');
      await openChat(result.chatId);
      return true;
    } catch (caught) {
      setLocalError(caught instanceof Error ? caught.message : 'Приглашение недействительно');
      return false;
    }
  };

  const startChatCall = async (camera?: boolean) => {
    if (!activeChat || busy || startingCall.current) return;
    startingCall.current = true;
    const chatId = activeChat;
    const roomId = generateRoomCode();
    try {
      const existing = await accountClient.request<{ call: ActiveChatCall | null }>(
        `/v1/chats/${chatId}/active-call`,
      );
      if (existing.call && !isOwnAbandonedCall(existing.call)) {
        onJoinRoom(existing.call.roomId, chatId, camera);
        return;
      }
      if (joinedRoomId) {
        onJoinRoom('');
        return;
      }
      await accountClient.request(`/v1/chats/${chatId}/calls`, {
        method: 'POST',
        body: JSON.stringify({ roomId }),
      });
      onCreateRoom(roomId, chatId, camera);
    } catch (caught) {
      try {
        const recovered = await accountClient.request<{ call: ActiveChatCall | null }>(
          `/v1/chats/${chatId}/active-call`,
        );
        if (recovered.call && !isOwnAbandonedCall(recovered.call)) {
          onJoinRoom(recovered.call.roomId, chatId, camera);
          return;
        }
      } catch {
        // Keep the original call error when recovery is unavailable.
      }
      setLocalError(caught instanceof Error ? caught.message : 'Не удалось начать звонок');
    } finally {
      startingCall.current = false;
    }
  };

  const addChatMember = async (username: string) => {
    if (!activeChat || !username.trim()) return false;
    try {
      await accountClient.request(`/v1/chats/${activeChat}/members`, {
        method: 'POST',
        body: JSON.stringify({ username: username.replace(/^@/, '') }),
      });
      await loadPage('chats');
      await loadChatMessages(activeChat, true);
      return true;
    } catch (caught) {
      setLocalError(caught instanceof Error ? caught.message : 'Не удалось добавить участника');
      return false;
    }
  };

  const updateChatRetention = async (retentionHours: 24 | 168 | 720 | null) => {
    if (!activeChat) return;
    try {
      await accountClient.request(`/v1/chats/${activeChat}/retention`, {
        method: 'PATCH',
        body: JSON.stringify({ retentionHours }),
      });
      setChats((current) =>
        current.map((chat) => (chat.id === activeChat ? { ...chat, retentionHours } : chat)),
      );
      await loadChatMessages(activeChat, true);
      setLocalError(`Срок хранения изменён`);
    } catch (caught) {
      setLocalError(caught instanceof Error ? caught.message : 'Не удалось изменить срок хранения');
    }
  };

  const clearChatHistory = async (chatId = activeChat) => {
    if (!chatId) return;
    try {
      await accountClient.request(`/v1/chats/${chatId}/messages`, { method: 'DELETE' });
      await clearChatImageCache(user.id);
      if (activeChatRef.current === chatId) {
        messagesPageStartRef.current = { chatId };
        setMessages([]);
        setPinnedMessage(undefined);
        setHasMoreMessages(false);
      }
      setChats((current) =>
        current.map((chat) =>
          chat.id === chatId
            ? { ...chat, lastMessage: null, lastMessageAt: null, lastMessageKind: null }
            : chat,
        ),
      );
      setLocalError('История чата очищена');
    } catch (caught) {
      setLocalError(caught instanceof Error ? caught.message : 'Не удалось очистить историю');
    }
  };

  const blockChatUser = async (userId: string) => {
    await accountClient.request(`/v1/blocks/${userId}`, { method: 'POST' });
    await clearChatImageCache(user.id);
    activeChatRef.current = undefined;
    messagesRequestIdRef.current += 1;
    messagesPageStartRef.current = {};
    setActiveChat(undefined);
    setMessages([]);
    setPinnedMessage(undefined);
    setHasMoreMessages(false);
    await loadPage('chats');
    setLocalError('Пользователь заблокирован');
  };

  const removeChatLocally = (chatId: string) => {
    messageSnapshots.current.delete(chatId);
    setChats((current) => current.filter((chat) => chat.id !== chatId));
    if (activeChatRef.current !== chatId) return;
    activeChatRef.current = undefined;
    messagesRequestIdRef.current += 1;
    messagesPageStartRef.current = {};
    setActiveChat(undefined);
    setMessages([]);
    setPinnedMessage(undefined);
    setHasMoreMessages(false);
  };

  const leaveGroup = async (chatId = activeChat) => {
    if (!chatId) return;
    const chat = chats.find((item) => item.id === chatId);
    if (chat?.type !== 'group') throw new Error('Личный чат нельзя покинуть');
    await accountClient.request(`/v1/chats/${chatId}/members/me`, { method: 'DELETE' });
    await clearChatImageCache(user.id);
    removeChatLocally(chatId);
    setLocalError('Вы покинули группу');
  };

  const deleteDirectChat = async () => {
    if (!activeChat) return;
    const chat = chats.find((item) => item.id === activeChat);
    if (chat?.type !== 'direct') return;
    await accountClient.request(`/v1/chats/${activeChat}`, { method: 'DELETE' });
    await clearChatImageCache(user.id);
    removeChatLocally(activeChat);
    setLocalError('Личный чат удалён у обоих');
  };

  const deleteChat = async (chatId: string) => {
    const chat = chats.find((item) => item.id === chatId);
    if (!chat) return;
    if (chat.type === 'group') {
      await leaveGroup(chatId);
      return;
    }
    await accountClient.request(`/v1/chats/${chatId}`, { method: 'DELETE' });
    await clearChatImageCache(user.id);
    removeChatLocally(chatId);
    setLocalError('Личный чат удалён у обоих');
  };

  return (
    <main
      className={`${embedded ? 'account-view-embedded' : 'account-shell account-shell-with-chat-sidebar'} ${
        page === 'home' ? 'account-home-shell' : ''
      }${mobileLayout ? ' mobile-account-shell' : ''}${page === 'chats' && activeChat ? ' mobile-chat-open' : ''}`}
      style={
        embedded
          ? undefined
          : ({ '--account-sidebar-width': `${accountSidebarWidth}px` } as CSSProperties)
      }
    >
      {!embedded && !mobileLayout && (
        <AccountSidebar
          callDock={callDock}
          user={user}
          activePage={page}
          readingChatId={activeChat}
          chats={visibleChats}
          friends={chatFriendOptions}
          chatsLoading={chatsLoading}
          updateStatus={updateStatus}
          onNavigate={(next) => next !== 'room' && navigatePage(next)}
          onOpenChat={openChat}
          onOpenSavedChat={openSavedChat}
          onArchiveChat={archiveChat}
          onManageChat={manageChat}
          onCreateGroup={createGroup}
          onLeaveGroup={leaveGroup}
          onInstallUpdate={onInstallUpdate}
          onSettings={onSettings}
          onLogout={onLogout}
        />
      )}
      {!embedded && !mobileLayout ? (
        <div
          className="account-sidebar-resizer"
          role="separator"
          aria-label={t('Изменить ширину боковой панели')}
          aria-orientation="vertical"
          aria-valuemin={ACCOUNT_SIDEBAR_MIN_WIDTH}
          aria-valuemax={ACCOUNT_SIDEBAR_MAX_WIDTH}
          aria-valuenow={Math.round(accountSidebarWidth)}
          tabIndex={0}
          onDoubleClick={resetAccountSidebarWidth}
          onPointerDown={startAccountSidebarResize}
          onPointerMove={resizeAccountSidebar}
          onPointerUp={finishAccountSidebarResize}
          onPointerCancel={finishAccountSidebarResize}
          onKeyDown={resizeAccountSidebarWithKeyboard}
        />
      ) : null}
      {!embedded && mobileLayout && !(page === 'chats' && activeChat) ? (
        <header className="mobile-app-header">
          <BrandLogo variant="compact" />
          <button type="button" aria-label={t('Открыть настройки')} onClick={() => onSettings()}>
            {user.avatarUrl ? (
              <CachedMediaImage src={user.avatarUrl} alt="" referrerPolicy="no-referrer" />
            ) : (
              user.displayName.slice(0, 1).toUpperCase()
            )}
          </button>
        </header>
      ) : null}
      <section
        data-subscription-draft-hidden={
          retainSubscriptionDraft && page !== 'chats' ? true : undefined
        }
        className={`account-content ${
          (
            page === 'home' || page === 'history'
              ? historyData.current.loaded
              : sidebarData.current.loaded
          )
            ? 'navigation-retained'
            : 'page-enter'
        } ${page === 'chats' ? 'account-content-chat' : ''}`}
      >
        <TransientNotice
          message={error || localError}
          tone={!error && localError === 'Группа сохранена' ? 'success' : 'error'}
          onDismiss={() => {
            setLocalError('');
            onClearError?.();
          }}
        />
        {page === 'home' && (
          <div className="home-dashboard">
            <section className="home-hero">
              <img className="home-hero-watermark" src={mascot} alt="" aria-hidden="true" />
              <p className="eyebrow">{t('СТАБИЛЬНАЯ СВЯЗЬ И РАБОТА БЕЗ VPN!')}</p>
              <h1>
                {mobileLayout
                  ? mobileGreeting(user.displayName)
                  : t('Добрый вечер, {name}', { name: user.displayName })}
              </h1>
              <p>{t('Создайте приватную комнату или войдите по приглашению.')}</p>
              <div className="home-room-actions">
                <button
                  className="primary home-create"
                  disabled={busy}
                  onClick={() => onCreateRoom()}
                >
                  <DoorOpen />
                  {t('Создать комнату')}
                </button>
                <div className="join-row">
                  <input
                    value={roomCode}
                    placeholder={t('Код или ссылка комнаты')}
                    onChange={(event) => setRoomCode(event.target.value)}
                  />
                  <button
                    aria-label={t('Войти')}
                    disabled={busy || !roomCode}
                    onClick={() => onJoinRoom(roomCode)}
                  >
                    {t('Войти')}
                  </button>
                </div>
              </div>
            </section>
            <div className="home-proof-row" aria-label={t('Преимущества Trlka')}>
              <span>
                <Users size={17} /> {t('До {count} участников', { count: ROOM_MAX_PARTICIPANTS })}
              </span>
              <span>
                <ShieldCheck size={17} /> {t('Приватный WebRTC')}
              </span>
              <span>
                <Clock3 size={17} /> {t('Без записи разговоров')}
              </span>
            </div>
            <RecentRooms
              calls={history}
              selfId={user.id}
              loading={historyLoading}
              onCreateAgain={() => onCreateRoom()}
            />
            {mobileLayout && (
              <button
                type="button"
                className="mobile-store-shortcut"
                onClick={() => navigatePage('store')}
              >
                <Store aria-hidden="true" />
                <span>{t('Магазин')}</span>
                <ChevronRight aria-hidden="true" />
              </button>
            )}
          </div>
        )}
        {page === 'friends' && (
          <FriendsPage
            userId={user.id}
            friends={friends}
            pending={pending}
            blocked={blocked}
            loading={friendsLoading}
            loadError={friendsLoadError}
            onRetry={() => void loadPage('friends')}
            onAdd={async (username) => {
              try {
                await accountClient.request('/v1/friends/requests', {
                  method: 'POST',
                  body: JSON.stringify({ username }),
                });
                await loadPage('friends');
              } catch (caught) {
                setLocalError(
                  caught instanceof Error ? caught.message : 'Не удалось отправить запрос',
                );
              }
            }}
            onAccept={async (requestId) => {
              try {
                await accountClient.request(`/v1/friends/requests/${requestId}/accept`, {
                  method: 'POST',
                });
                await loadPage('friends');
              } catch (caught) {
                setLocalError(
                  caught instanceof Error ? caught.message : 'Не удалось принять запрос',
                );
              }
            }}
            onDecline={async (requestId) => {
              try {
                await accountClient.request(`/v1/friends/requests/${requestId}/decline`, {
                  method: 'POST',
                });
                await loadPage('friends');
              } catch (caught) {
                setLocalError(
                  caught instanceof Error ? caught.message : 'Не удалось отклонить запрос',
                );
              }
            }}
            onCancel={async (requestId) => {
              try {
                await accountClient.request(`/v1/friends/requests/${requestId}`, {
                  method: 'DELETE',
                });
                await loadPage('friends');
              } catch (caught) {
                await loadPage('friends');
                setLocalError(
                  caught instanceof Error ? caught.message : 'Не удалось отменить запрос',
                );
              }
            }}
            onMessage={startDirectChat}
            onCall={startDirectCall}
            onOpenChat={async (chatId) => {
              navigatePage('chats');
              await openChat(chatId);
            }}
            onRemove={async (friendId) => {
              try {
                await accountClient.request(`/v1/friends/${friendId}`, { method: 'DELETE' });
                await loadPage('friends');
              } catch (caught) {
                setLocalError(
                  caught instanceof Error ? caught.message : 'Не удалось удалить друга',
                );
              }
            }}
            onBlock={async (friendId) => {
              try {
                await accountClient.request(`/v1/blocks/${friendId}`, { method: 'POST' });
                await loadPage('friends');
              } catch (caught) {
                setLocalError(
                  caught instanceof Error
                    ? caught.message
                    : 'Не удалось заблокировать пользователя',
                );
              }
            }}
            onUnblock={async (friendId) => {
              try {
                await accountClient.request(`/v1/blocks/${friendId}`, { method: 'DELETE' });
                await loadPage('friends');
              } catch (caught) {
                setLocalError(
                  caught instanceof Error ? caught.message : 'Не удалось снять блокировку',
                );
              }
            }}
          />
        )}
        {(page === 'chats' || retainSubscriptionDraft) && activeChat === SERVICE_CHAT_ID && (
          <ServiceChat
            cache={serviceChatCache.current}
            user={user}
            onBack={() => {
              activeChatRef.current = undefined;
              setActiveChat(undefined);
            }}
          />
        )}
        {(page === 'chats' || retainSubscriptionDraft) && activeChat !== SERVICE_CHAT_ID && (
          <ChatsPage
            joinedChatId={joinedChatId}
            callToolbarTarget={callToolbarTarget}
            onRevealCallChat={onRevealCallChat}
            joinedRoomId={joinedRoomId}
            externalSidebar={!mobileLayout}
            mobile={mobileLayout}
            userId={user.id}
            chats={visibleChats}
            friends={chatFriendOptions}
            activeChatId={activeChat}
            messages={messages}
            pinnedMessage={pinnedMessage}
            chatsLoading={chatsLoading}
            messagesLoading={messagesLoading}
            messagesError={messagesError}
            sentMessageVersion={sentMessageVersion}
            hasMoreMessages={hasMoreMessages}
            profileRevision={profileRevision}
            slowModeUntil={
              chatSlowMode && chatSlowMode.chatId === activeChat ? chatSlowMode.until : undefined
            }
            onOpenChat={openChat}
            onOpenSavedChat={openSavedChat}
            onArchiveChat={archiveChat}
            onCloseChat={() => {
              activeChatRef.current = undefined;
              messagesRequestIdRef.current += 1;
              messagesPageStartRef.current = {};
              setActiveChat(undefined);
              setMessages([]);
              setPinnedMessage(undefined);
              setHasMoreMessages(false);
            }}
            onRetryMessages={() => activeChat && void loadChatMessages(activeChat)}
            onLoadOlder={loadOlderMessages}
            onSendMessage={sendMessage}
            onSendImage={sendImage}
            onSendFile={sendFile}
            onSendGif={sendGif}
            onReactMessage={reactToMessage}
            onPinMessage={pinMessage}
            onEditMessage={editMessage}
            onDeleteMessage={deleteMessage}
            onForwardMessage={forwardMessage}
            onRevealMessage={revealMessage}
            onCreateGroup={createGroup}
            onJoinInvite={joinInvite}
            onStartCall={startChatCall}
            onCreateInvite={createInvite}
            onUpdateGroupAvatar={updateGroupAvatar}
            onUpdateRetention={updateChatRetention}
            onClearHistory={clearChatHistory}
            onBlockUser={blockChatUser}
            onDeleteDirectChat={deleteDirectChat}
            onDeleteChat={deleteChat}
            onLeaveGroup={() => leaveGroup()}
            onAddMember={addChatMember}
            onJoinCall={(code, source) =>
              onJoinRoom(code, source === 'room-invite' ? undefined : activeChat)
            }
          />
        )}
        {page === 'store' && (user.canAccessStore ? <StorePage /> : <StoreLocked />)}
        {page === 'history' && (
          <CallHistory history={history} loading={historyLoading} onCallAgain={onCreateRoom} />
        )}
      </section>
      {!embedded && mobileLayout && !(page === 'chats' && activeChat) ? (
        <MobileNavigation
          activePage={page}
          storeUnlocked={user.canAccessStore}
          onNavigate={navigatePage}
        />
      ) : null}
    </main>
  );
}

function historyMonth(date: Date) {
  return date.getFullYear() * 12 + date.getMonth();
}

function historyMonthLabel(month: number) {
  const label = new Intl.DateTimeFormat(appLanguage(), {
    month: 'long',
    year: 'numeric',
  }).format(new Date(Math.floor(month / 12), month % 12, 1));
  return label.charAt(0).toUpperCase() + label.slice(1);
}

function historySummary(calls: CallItem[]) {
  const count = calls.length;
  const plural = new Intl.PluralRules(appLanguage()).select(count);
  const callsLabel = plural === 'one' ? 'звонок' : plural === 'few' ? 'звонка' : 'звонков';
  const seconds = calls.reduce((total, call) => total + Math.max(0, call.duration_seconds), 0);
  const minutes = Math.floor(seconds / 60);
  const hours = Math.floor(minutes / 60);
  const remainder = minutes % 60;
  const duration = hours
    ? [`${hours} ${t('ч')}`, remainder ? `${remainder} ${t('мин')}` : ''].filter(Boolean).join(' ')
    : minutes || !seconds
      ? `${minutes} ${t('мин')}`
      : `${seconds} ${t('сек')}`;
  return `${count} ${t(callsLabel)} · ${duration}`;
}

function CallHistory({
  history,
  loading,
  onCallAgain,
}: {
  history: CallItem[];
  loading: boolean;
  onCallAgain(): void;
}) {
  const [period, setPeriod] = useState('all');
  const periodMenuRef = useRef<HTMLDetailsElement>(null);
  const periodTriggerRef = useRef<HTMLElement>(null);

  useEffect(() => {
    const closeOutside = (event: PointerEvent) => {
      const menu = periodMenuRef.current;
      if (menu?.open && event.target instanceof Node && !menu.contains(event.target)) {
        menu.open = false;
      }
    };
    document.addEventListener('pointerdown', closeOutside);
    return () => document.removeEventListener('pointerdown', closeOutside);
  }, []);

  const closePeriodMenu = () => {
    if (periodMenuRef.current) periodMenuRef.current.open = false;
    periodTriggerRef.current?.focus();
  };

  const currentMonth = historyMonth(new Date());
  const grouped = new Map<number, CallItem[]>([[currentMonth, []]]);
  for (const call of history) {
    const month = historyMonth(new Date(call.started_at));
    const calls = grouped.get(month) ?? [];
    calls.push(call);
    grouped.set(month, calls);
  }

  const months = [...grouped.keys()].sort((first, second) => second - first);
  const selectedPeriod = grouped.has(Number(period)) ? period : 'all';
  const visibleMonths = selectedPeriod === 'all' ? months : [Number(selectedPeriod)];
  const visibleCalls = selectedPeriod === 'all' ? history : grouped.get(Number(selectedPeriod))!;

  return (
    <div>
      <Header title={t('История звонков')} subtitle={t('Содержание разговоров не сохраняется')} />
      <div className="history-filter">
        <div className="history-filter-field">
          <span>{t('Период')}</span>
          <details
            className="history-period-menu"
            ref={periodMenuRef}
            onBlur={(event) => {
              if (!event.currentTarget.contains(event.relatedTarget)) {
                event.currentTarget.open = false;
              }
            }}
            onKeyDown={(event) => {
              if (event.key === 'Escape' && event.currentTarget.open) {
                event.preventDefault();
                closePeriodMenu();
              }
            }}
          >
            <summary ref={periodTriggerRef} aria-label={t('Период звонков')}>
              {selectedPeriod === 'all' ? t('Все') : historyMonthLabel(Number(selectedPeriod))}
              <ChevronDown size={15} aria-hidden="true" />
            </summary>
            <div className="history-period-options" role="group" aria-label={t('Периоды звонков')}>
              {[
                { value: 'all', label: 'Все' },
                ...months.map((month) => ({
                  value: String(month),
                  label: historyMonthLabel(month),
                })),
              ].map(({ value, label }) => (
                <button
                  type="button"
                  key={value}
                  aria-pressed={selectedPeriod === value}
                  onClick={() => {
                    setPeriod(value);
                    closePeriodMenu();
                  }}
                >
                  {label}
                  {selectedPeriod === value && <Check size={15} aria-hidden="true" />}
                </button>
              ))}
            </div>
          </details>
        </div>
        <p aria-live="polite">{loading ? t('Загружаем звонки…') : historySummary(visibleCalls)}</p>
      </div>
      {history.length >= 100 && (
        <p className="history-limit">{t('Статистика по последним 100 звонкам.')}</p>
      )}
      {visibleCalls.length > 0 ? (
        <div className="history-list">
          {visibleMonths.map((month) => {
            const calls = grouped.get(month)!;
            if (!calls.length) return null;
            return (
              <section className="history-period" key={month}>
                <h2>
                  {historyMonthLabel(month)} — {historySummary(calls)}
                </h2>
                {calls.map((call) => (
                  <HistoryCallCard call={call} key={call.id} onCallAgain={onCallAgain} />
                ))}
              </section>
            );
          })}
        </div>
      ) : !loading ? (
        <div className="dashboard-empty">
          <span>
            <History size={24} />
          </span>
          <strong>
            {selectedPeriod === 'all' ? t('История звонков пуста') : t('За этот месяц звонков нет')}
          </strong>
          <p>{t('Здесь будут отображаться только время, длительность и участники звонков.')}</p>
        </div>
      ) : null}
    </div>
  );
}

function HistoryCallCard({ call, onCallAgain }: { call: CallItem; onCallAgain(): void }) {
  const participants = uniqueCallParticipants(call.participants);
  const visibleParticipants = participants.slice(0, 4);
  const hiddenCount = Math.max(0, participants.length - visibleParticipants.length);
  return (
    <article className="social-card history-call-card">
      <span className="history-participant-avatars" aria-hidden="true">
        {visibleParticipants.map((participant, index) => (
          <span key={participant.userId ?? `${participant.displayName}-${index}`}>
            {participant.avatarUrl ? (
              <CachedMediaImage src={participant.avatarUrl} alt="" referrerPolicy="no-referrer" />
            ) : (
              participant.displayName.slice(0, 1).toUpperCase()
            )}
          </span>
        ))}
        {hiddenCount > 0 && <span className="history-avatar-overflow">+{hiddenCount}</span>}
      </span>
      <span className="history-call-copy">
        <strong>{new Date(call.started_at).toLocaleString(appLanguage())}</strong>
        <small>
          {participants.length
            ? participants.map((participant) => participant.displayName).join(', ')
            : t('Участники не указаны')}{' '}
          · {Math.max(1, Math.round(call.duration_seconds / 60))} {t('мин')}
        </small>
      </span>
      <button
        className="history-call-again-button"
        data-tooltip={t('Создать новую комнату')}
        onClick={onCallAgain}
      >
        <PhoneCall size={16} aria-hidden="true" />
        {t('Позвонить снова')}
      </button>
    </article>
  );
}

export function RecentRooms({
  calls,
  selfId,
  loading,
  onCreateAgain,
}: {
  calls: CallItem[];
  selfId: string;
  loading: boolean;
  onCreateAgain(): void;
}) {
  const recent = calls
    .filter((call) => hasConversationParticipants(call.participants))
    .sort((left, right) => Date.parse(right.started_at) - Date.parse(left.started_at))
    .slice(0, 4);
  return (
    <section className="recent-rooms" aria-labelledby="recent-rooms-title" aria-busy={loading}>
      <header>
        <div>
          <p>{t('ВАШИ ЗВОНКИ')}</p>
          <h2 id="recent-rooms-title">{t('Недавние комнаты')}</h2>
        </div>
        <span>{t('Последние {count}', { count: Math.min(4, recent.length) || '—' })}</span>
      </header>
      {loading ? (
        <div className="recent-room-grid recent-room-loading" aria-label={t('Загружаем историю')}>
          <i />
          <i />
        </div>
      ) : recent.length ? (
        <div className="recent-room-grid">
          {recent.map((call, index) => {
            const participants = uniqueCallParticipants(call.participants);
            const others = participants.filter((participant) => participant.userId !== selfId);
            const title = others.length
              ? others.length === 1
                ? t('Комната с {name}', { name: others[0].displayName })
                : t('Групповой звонок · {count}', { count: others.length + 1 })
              : t('Приватная комната');
            return (
              <article
                className="recent-room-card"
                style={{ '--recent-index': index } as CSSProperties}
                key={call.id}
              >
                <span className="recent-room-avatars" aria-hidden="true">
                  {(others.length ? others : participants)
                    .slice(0, 3)
                    .map((participant, participantIndex) => (
                      <i
                        key={participant.userId ?? `${participant.displayName}-${participantIndex}`}
                      >
                        {participant.avatarUrl ? (
                          <CachedMediaImage
                            src={participant.avatarUrl}
                            alt=""
                            referrerPolicy="no-referrer"
                          />
                        ) : (
                          participant.displayName.slice(0, 1).toUpperCase()
                        )}
                      </i>
                    ))}
                  {!participants.length && <PhoneCall />}
                </span>
                <span className="recent-room-copy">
                  <strong>{title}</strong>
                  <small>
                    {formatRecentDate(call.started_at)} ·{formatCallDuration(call.duration_seconds)}
                  </small>
                </span>
                <button onClick={onCreateAgain}>
                  <PhoneCall size={15} /> {t('Создать снова')}
                </button>
              </article>
            );
          })}
        </div>
      ) : (
        <div className="recent-rooms-empty">
          <span>
            <History size={20} />
          </span>
          <div>
            <strong>{t('Недавних комнат пока нет')}</strong>
            <p>{t('Создайте первую комнату — она появится здесь.')}</p>
          </div>
        </div>
      )}
    </section>
  );
}

export function TransientNotice({
  message,
  tone = 'error',
  onDismiss,
}: {
  message: string;
  tone?: 'success' | 'error';
  onDismiss(): void;
}) {
  const [closing, setClosing] = useState(false);
  const onDismissRef = useRef(onDismiss);
  useEffect(() => {
    onDismissRef.current = onDismiss;
  }, [onDismiss]);
  useEffect(() => {
    if (!message) return;
    setClosing(false);
    const fadeTimer = window.setTimeout(() => setClosing(true), 3_600);
    const dismissTimer = window.setTimeout(() => onDismissRef.current(), 4_000);
    return () => {
      window.clearTimeout(fadeTimer);
      window.clearTimeout(dismissTimer);
    };
  }, [message]);
  if (!message) return null;
  return (
    <div
      className={`home-transient-notice ${tone} ${closing ? 'closing' : ''}`}
      role={tone === 'error' ? 'alert' : 'status'}
    >
      {message}
    </div>
  );
}

function appendMessage(messages: MessageItem[], message: MessageItem) {
  if (messages.some((current) => current.id === message.id)) return messages;
  return [...messages, message].sort(
    (a, b) => new Date(a.created_at).getTime() - new Date(b.created_at).getTime(),
  );
}

function removeMessageAndMarkReplies(messages: MessageItem[], messageId: string) {
  return messages
    .filter((message) => message.id !== messageId)
    .map((message) => {
      const replyTo = message.reply_to;
      const metadataReply = message.metadata?.replyTo;
      if (replyTo?.id !== messageId && metadataReply?.id !== messageId) return message;
      return {
        ...message,
        ...(replyTo?.id === messageId ? { reply_to: { ...replyTo, body: '', deleted: true } } : {}),
        ...(metadataReply?.id === messageId
          ? {
              metadata: {
                ...message.metadata,
                replyTo: { ...metadataReply, body: '', deleted: true },
              },
            }
          : {}),
      };
    });
}

function promoteChat(chats: ChatItem[], chatId: string, message: MessageItem) {
  const changed = chats.find((chat) => chat.id === chatId);
  if (!changed) return chats;
  return [
    {
      ...changed,
      lastMessage:
        message.kind === 'image'
          ? message.body || 'Фотография'
          : message.kind === 'file'
            ? message.body || String(message.metadata?.filename || 'Файл')
            : message.body,
      lastMessageAt: message.created_at,
      lastMessageKind: message.kind,
    },
    ...chats.filter((chat) => chat.id !== chatId),
  ];
}

function chatWithLatestMessage(chat: ChatItem, message?: MessageItem | null): ChatItem {
  if (!message) return { ...chat, lastMessage: null, lastMessageAt: null, lastMessageKind: null };
  return {
    ...chat,
    lastMessage:
      message.kind === 'image'
        ? message.body || 'Фотография'
        : message.kind === 'file'
          ? message.body || String(message.metadata?.filename || 'Файл')
          : message.body,
    lastMessageAt: message.created_at,
    lastMessageKind: message.kind,
  };
}

function Header({ title, subtitle }: { title: string; subtitle: string }) {
  return (
    <header className="account-page-header">
      <div>
        <h1>{title}</h1>
        <p>{subtitle}</p>
      </div>
    </header>
  );
}

function historyPeriod(startedAt: string): 'Сегодня' | 'Вчера' | 'Ранее' {
  const day = new Date(startedAt);
  const now = new Date();
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const callDay = new Date(day.getFullYear(), day.getMonth(), day.getDate()).getTime();
  if (callDay === today) return 'Сегодня';
  if (callDay === today - 86_400_000) return 'Вчера';
  return 'Ранее';
}

function formatRecentDate(startedAt: string) {
  const date = new Date(startedAt);
  const period = historyPeriod(startedAt);
  if (period === 'Сегодня' || period === 'Вчера')
    return `${t(period)}, ${date.toLocaleTimeString(appLanguage(), { hour: '2-digit', minute: '2-digit' })}`;
  return date.toLocaleDateString(appLanguage(), { day: '2-digit', month: 'short' });
}

function formatCallDuration(seconds: number) {
  if (seconds < 60) return t('меньше минуты');
  return `${Math.max(1, Math.round(seconds / 60))} ${t('мин')}`;
}
