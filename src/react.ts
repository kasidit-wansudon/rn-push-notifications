import { useSyncExternalStore } from 'react';
import { Linking } from 'react-native';
import type { Push, PushState } from './client';

export function usePush(push: Push): PushState {
  return useSyncExternalStore(push.subscribe, push.getState);
}

/**
 * For the `linking` property of React Navigation: `linking={{ ...pushLinking(push, 'shop://'), config }}`.
 * Tapped notifications and ordinary links then go through the same table of screens.
 */
export function pushLinking(push: Push, prefix: `${string}://`) {
  return {
    prefixes: [prefix],
    // A tap that started the app is not returned here, because nobody may be signed in yet. It comes later.
    getInitialURL: () => Linking.getInitialURL(),
    subscribe(listener: (url: string) => void) {
      const links = Linking.addEventListener('url', ({ url }) => listener(url));
      const taps = push.onOpen((path) => listener(prefix + path.slice(1)));
      return () => {
        links.remove();
        taps();
      };
    },
  };
}
