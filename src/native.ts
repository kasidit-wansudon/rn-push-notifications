import {
  deleteToken, getInitialNotification, getMessaging, getToken, isDeviceRegisteredForRemoteMessages, onMessage, onNotificationOpenedApp,
  onTokenRefresh, registerDeviceForRemoteMessages, type RemoteMessage,
} from '@react-native-firebase/messaging';
import { AppState, Platform } from 'react-native';
import notifee, {
  AndroidImportance, AuthorizationStatus, EventType, RepeatFrequency, TriggerType, type Notification, type NotificationSettings,
} from 'react-native-notify-kit';
import type { Alarm, Category, Message, Permission, Phone } from './phone';

const IMPORTANCE = { high: AndroidImportance.HIGH, normal: AndroidImportance.DEFAULT, low: AndroidImportance.LOW };
const REPEAT = { daily: RepeatFrequency.DAILY, weekly: RepeatFrequency.WEEKLY };

const text = (value: unknown) => (typeof value === 'string' && value !== '' ? value : undefined);

function fromPush({ messageId, data = {}, notification = {} }: RemoteMessage): Message {
  const badge = Number(notification.ios?.badge ?? notification.android?.count ?? NaN);
  return {
    id: text(data.id) ?? messageId ?? '',
    user: text(data.user),
    category: text(data.category) ?? '',
    title: notification.title ?? '',
    body: notification.body ?? '',
    link: text(data.link),
    ...(Number.isFinite(badge) && { badge }),
  };
}

function fromLocal({ id = '', title = '', body = '', data = {} }: Notification): Message {
  return { id, user: text(data.user), category: text(data.category) ?? '', title, body, link: text(data.link) };
}

function toLocal({ id, user, category, title, body, link }: Message): Notification {
  return {
    id, title, body,
    data: { category, ...(user && { user }), ...(link && { link }) },
    android: { channelId: category, pressAction: { id: 'default' } },
    ios: { sound: 'default', threadId: category },
  };
}

function permissionOf({ authorizationStatus }: NotificationSettings): Permission {
  if (authorizationStatus === AuthorizationStatus.NOT_DETERMINED) return 'undetermined';
  return authorizationStatus === AuthorizationStatus.DENIED ? 'denied' : 'granted';
}

/**
 * Firebase Messaging delivers, Notify Kit shows and schedules. Call this in `index.js`, before the app is
 * registered: Android reports taps from the background to a listener that has to exist that early.
 */
export function nativePhone(): Phone {
  const messaging = getMessaging();
  const taps: Message[] = [];
  let onTap: ((message: Message) => void) | null = null;
  const tap = (message: Message) => (onTap ? onTap(message) : void taps.push(message));

  notifee.onBackgroundEvent(async ({ type, detail }) => {
    if (type === EventType.PRESS && detail.notification) tap(fromLocal(detail.notification));
  });
  // Otherwise Notify Kit swallows the taps on pushes on iOS and Firebase never hears of them.
  if (Platform.OS === 'ios') void notifee.setNotificationConfig({ ios: { handleRemoteNotifications: false } });

  return {
    os: Platform.OS === 'ios' ? 'ios' : 'android',
    permission: async () => permissionOf(await notifee.getNotificationSettings()),
    askPermission: async () => permissionOf(await notifee.requestPermission()),
    async token() {
      if (Platform.OS === 'ios' && !isDeviceRegisteredForRemoteMessages(messaging)) await registerDeviceForRemoteMessages(messaging);
      return getToken(messaging);
    },
    forgetToken: () => deleteToken(messaging),
    onToken: (listener) => onTokenRefresh(messaging, listener),
    onMessage: (listener) =>
      onMessage(messaging, (message) => {
        if (message.notification) listener(fromPush(message)); // without it, it is a silent push of somebody else
      }),
    onTap(listener) {
      onTap = listener;
      taps.splice(0).forEach(listener);
      void getInitialNotification(messaging).then((message) => message && tap(fromPush(message)));
      void notifee.getInitialNotification().then((initial) => initial && tap(fromLocal(initial.notification)));
      const offs = [
        onNotificationOpenedApp(messaging, (message) => tap(fromPush(message))),
        notifee.onForegroundEvent(({ type, detail }) => {
          if (type === EventType.PRESS && detail.notification) tap(fromLocal(detail.notification));
        }),
      ];
      return () => {
        onTap = null;
        offs.forEach((off) => off());
      };
    },
    onActive(listener) {
      const subscription = AppState.addEventListener('change', (state) => state === 'active' && listener());
      return () => subscription.remove();
    },
    async setCategories(categories: readonly Category[]) {
      await notifee.createChannels(categories.map(({ id, name, importance = 'normal' }) => ({ id, name, importance: IMPORTANCE[importance] })));
    },
    async show(message) {
      await notifee.displayNotification(toLocal(message));
    },
    async schedule({ first, repeat, ...message }: Alarm) {
      await notifee.createTriggerNotification(toLocal(message), {
        type: TriggerType.TIMESTAMP, timestamp: first, ...(repeat && { repeatFrequency: REPEAT[repeat] }),
      });
    },
    scheduled: () => notifee.getTriggerNotificationIds(),
    cancel: (id) => notifee.cancelTriggerNotification(id),
    clear: () => notifee.cancelAllNotifications(),
    setBadge: (count) => notifee.setBadgeCount(count),
  };
}
