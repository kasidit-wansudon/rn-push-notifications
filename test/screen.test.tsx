import { act, fireEvent, render, screen, waitFor } from '@testing-library/react-native';
import { Linking } from 'react-native';
import { NotificationsScreen } from '../example/App';
import { pushLinking } from '../src';
import { createWorld, settle } from './world';

test('the example: ask, receive, mute, read', async () => {
  const world = createWorld();
  const app = world.app();
  app.device.permission = 'undetermined';
  await app.signIn('ada');
  await render(<NotificationsScreen push={app.push} />);

  await fireEvent.press(screen.getByRole('button', { name: 'Turn on notifications' }));
  await waitFor(() => expect(screen.queryByText('Turn on notifications')).toBeNull());

  await act(() => world.send('ada', { title: 'Order 42 left the shop' }));
  expect(await screen.findByText('Order 42 left the shop')).toBeTruthy();
  expect(screen.getByText('Inbox, 1 new')).toBeTruthy();

  await fireEvent(screen.getByLabelText('offers'), 'valueChange', false);
  await waitFor(() => expect(world.store.preferences('ada').categories).toEqual({ offers: false }));
  world.wire.online = false;
  await fireEvent(screen.getByLabelText('orders'), 'valueChange', false);
  expect(await screen.findByRole('alert')).toHaveTextContent('No answer from the push server');
  expect(screen.getByLabelText('orders').props.value).toBe(true);
  world.wire.online = true;

  await fireEvent.press(screen.getByRole('button', { name: 'Mark all as read' }));
  expect(await screen.findByText('Inbox')).toBeTruthy();
  await fireEvent.press(screen.getByRole('button', { name: /every Monday/ }));
  await waitFor(() => expect([...app.device.alarms.keys()]).toEqual(['reminder:week']));
  app.stop();
});

test('React Navigation gets taps and ordinary links through one door', async () => {
  const listeners = new Set<(event: { url: string }) => void>();
  jest.spyOn(Linking, 'addEventListener').mockImplementation(((_: string, listener: never) => {
    listeners.add(listener);
    return { remove: () => listeners.delete(listener) };
  }) as never);
  const world = createWorld();
  const app = world.app();
  await app.signIn('ada');
  const urls: string[] = [];
  const linking = pushLinking(app.push, 'shop://');
  const stop = linking.subscribe((url) => urls.push(url));

  const id = await world.send('ada', { link: '/orders/42?from=push' });
  app.device.tap(id);
  listeners.forEach((listener) => listener({ url: 'shop://offers' }));
  expect(urls).toEqual(['shop://orders/42?from=push', 'shop://offers']);

  stop();
  expect(listeners.size).toBe(0);
  app.device.tap(await world.send('ada', { link: '/orders/43' }));
  await settle();
  expect(urls).toHaveLength(2);
  app.stop();
});
