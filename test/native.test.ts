import * as messaging from '@react-native-firebase/messaging';
import { AppState, Platform } from 'react-native';
import notifee from 'react-native-notify-kit';
import { nativePhone } from '../src/native';

// What the two libraries would do on a phone is not tested here. Only that they are called the right way and
// that their messages are understood.
jest.mock('@react-native-firebase/messaging', () => ({
  getMessaging: jest.fn(() => 'messaging'),
  getInitialNotification: jest.fn(async () => null),
  onNotificationOpenedApp: jest.fn(() => jest.fn()),
  onMessage: jest.fn(() => jest.fn()),
  onTokenRefresh: jest.fn(() => jest.fn()),
  getToken: jest.fn(async () => 'token'),
  deleteToken: jest.fn(async () => {}),
  isDeviceRegisteredForRemoteMessages: jest.fn(() => false),
  registerDeviceForRemoteMessages: jest.fn(async () => {}),
}));
jest.mock('react-native-notify-kit', () => ({
  __esModule: true,
  ...jest.requireActual('react-native-notify-kit/dist/types/Trigger'),
  ...jest.requireActual('react-native-notify-kit/dist/types/Notification'),
  ...jest.requireActual('react-native-notify-kit/dist/types/NotificationAndroid'),
  ...jest.requireActual('react-native-notify-kit/dist/types/NotificationIOS'),
  default: {
    onBackgroundEvent: jest.fn(),
    onForegroundEvent: jest.fn(() => jest.fn()),
    getInitialNotification: jest.fn(async () => null),
    setNotificationConfig: jest.fn(async () => {}),
    getNotificationSettings: jest.fn(async () => ({ authorizationStatus: -1 })),
    requestPermission: jest.fn(async () => ({ authorizationStatus: 2 })),
    displayNotification: jest.fn(async () => 'id'),
    createTriggerNotification: jest.fn(async () => 'id'),
    createChannels: jest.fn(async () => {}),
  },
}));

const fcm = jest.mocked(messaging);
const kit = jest.mocked(notifee);
const PRESS = 1;
const remote = {
  messageId: '0:123', data: { id: 'n1', user: 'ada', category: 'orders', link: '/orders/42' },
  notification: { title: 'Hello', body: 'World', ios: { badge: '3' } },
} as unknown as messaging.RemoteMessage;
const flush = () => new Promise((resolve) => setImmediate(resolve));

test('a push is understood, and a console message without our data as well', () => {
  const listener = jest.fn();
  nativePhone().onMessage(listener);
  const arrive = fcm.onMessage.mock.lastCall![1];
  arrive(remote);
  expect(listener).toHaveBeenLastCalledWith({ id: 'n1', user: 'ada', category: 'orders', title: 'Hello', body: 'World', link: '/orders/42', badge: 3 });
  arrive({ messageId: '0:9', notification: { title: 'Typed by hand' } } as never);
  expect(listener).toHaveBeenLastCalledWith({ id: '0:9', category: '', title: 'Typed by hand', body: '' });
  arrive({ messageId: '0:10', data: { silent: '1' } } as never);
  expect(listener).toHaveBeenCalledTimes(2);
});

test('all five ways in which a tap is reported lead to one listener, also the early ones', async () => {
  const phone = nativePhone();
  const local = (id: string) => ({ type: PRESS, detail: { notification: { id, title: '', body: '', data: { category: 'orders' } } } }) as never;
  await kit.onBackgroundEvent.mock.lastCall![0](local('background')); // before anybody listens
  fcm.getInitialNotification.mockResolvedValueOnce(remote);
  kit.getInitialNotification.mockResolvedValueOnce({ notification: { id: 'started', data: {} }, pressAction: { id: 'default' } } as never);
  const ids: string[] = [];
  const stop = phone.onTap(({ id }) => ids.push(id));
  await flush();
  fcm.onNotificationOpenedApp.mock.lastCall![1](remote);
  kit.onForegroundEvent.mock.lastCall![0](local('banner'));
  kit.onForegroundEvent.mock.lastCall![0]({ type: 0, detail: { notification: { id: 'swiped away' } } } as never);
  expect(ids).toEqual(['background', 'n1', 'started', 'n1', 'banner']);
  stop();
  await kit.onBackgroundEvent.mock.lastCall![0](local('later'));
  expect(ids).toHaveLength(5);
});

test('the taps on pushes are left to Firebase on iOS, which is registered with Apple before the token is read', async () => {
  const phone = nativePhone();
  expect(Platform.OS).toBe('ios');
  expect(kit.setNotificationConfig).toHaveBeenCalledWith({ ios: { handleRemoteNotifications: false } });
  expect(await phone.token()).toBe('token');
  expect(fcm.registerDeviceForRemoteMessages.mock.invocationCallOrder[0]!).toBeLessThan(fcm.getToken.mock.invocationCallOrder[0]!);
});

test('permission, channels, showing and scheduling', async () => {
  const phone = nativePhone();
  expect([await phone.permission(), await phone.askPermission()]).toEqual(['undetermined', 'granted']); // 2 is "provisional"
  kit.getNotificationSettings.mockResolvedValueOnce({ authorizationStatus: 0 } as never);
  expect(await phone.permission()).toBe('denied');

  await phone.setCategories([{ id: 'orders', name: 'Orders', importance: 'high' }, { id: 'offers', name: 'Offers' }]);
  expect(kit.createChannels).toHaveBeenCalledWith([{ id: 'orders', name: 'Orders', importance: 4 }, { id: 'offers', name: 'Offers', importance: 3 }]);

  await phone.show({ id: 'n1', user: 'ada', category: 'orders', title: 'Hello', body: 'World', link: '/orders/42', badge: 3 });
  const shown = kit.displayNotification.mock.lastCall![0];
  expect(shown).toMatchObject({ id: 'n1', data: { category: 'orders', user: 'ada', link: '/orders/42' }, android: { channelId: 'orders', pressAction: { id: 'default' } } });

  await phone.schedule({ id: 'reminder:tea', category: 'offers', title: 'Tea', body: '', first: 123, repeat: 'daily' });
  expect(kit.createTriggerNotification).toHaveBeenCalledWith(expect.objectContaining({ id: 'reminder:tea' }), { type: 0, timestamp: 123, repeatFrequency: 1 });
  await phone.schedule({ id: 'reminder:once', category: 'offers', title: 'Once', body: '', first: 456 });
  expect(kit.createTriggerNotification).toHaveBeenLastCalledWith(expect.anything(), { type: 0, timestamp: 456 });
});

test('only coming to the front counts as active', () => {
  const add = jest.spyOn(AppState, 'addEventListener').mockReturnValue({ remove: jest.fn() } as never);
  const listener = jest.fn();
  nativePhone().onActive(listener);
  const change = add.mock.lastCall![1] as (state: string) => void;
  for (const state of ['inactive', 'background', 'active']) change(state);
  expect(listener).toHaveBeenCalledTimes(1);
});
