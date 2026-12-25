export type Permission = 'granted' | 'denied' | 'undetermined';

export interface Category {
  id: string;
  /** Shown in the Android settings, where the user can mute it as well. */
  name: string;
  importance?: 'high' | 'normal' | 'low';
}

export interface Message {
  id: string;
  /** Whom it is for. Missing in reminders and in messages typed into the Firebase console. */
  user?: string;
  category: string;
  title: string;
  body: string;
  link?: string;
  badge?: number;
}

export interface Alarm extends Omit<Message, 'user' | 'badge'> {
  /** Milliseconds since 1970. With `repeat` the first time, after that the phone counts by itself. */
  first: number;
  repeat?: 'daily' | 'weekly';
}

export type Off = () => void;

/**
 * Everything this library wants from a phone. `nativePhone()` does it with Firebase Messaging and
 * Notify Kit, the tests with an object.
 */
export interface Phone {
  os: 'ios' | 'android';
  permission(): Promise<Permission>;
  askPermission(): Promise<Permission>;
  token(): Promise<string>;
  /** Makes the token worthless. The next call of `token` returns another one. */
  forgetToken(): Promise<void>;
  onToken(listener: (token: string) => void): Off;
  /** A push that arrives while the app is open. The system does not show it then. */
  onMessage(listener: (message: Message) => void): Off;
  /** A tap on any notification, also on the one that started the app. The same tap may be reported twice. */
  onTap(listener: (message: Message) => void): Off;
  onActive(listener: () => void): Off;
  setCategories(categories: readonly Category[]): Promise<void>;
  show(message: Message): Promise<void>;
  schedule(alarm: Alarm): Promise<void>;
  scheduled(): Promise<string[]>;
  cancel(id: string): Promise<void>;
  /** Removes what is on the screen and what is scheduled. */
  clear(): Promise<void>;
  setBadge(count: number): Promise<void>;
}

/** AsyncStorage fits. */
export interface Storage {
  getItem(key: string): Promise<string | null>;
  setItem(key: string, value: string): Promise<unknown>;
  removeItem(key: string): Promise<unknown>;
}
