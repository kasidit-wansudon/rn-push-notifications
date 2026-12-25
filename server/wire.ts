/** What travels between the app and the server. Both sides import these types. */

export interface Registration {
  token: string;
  platform: 'ios' | 'android';
}

export interface InboxItem {
  id: string;
  category: string;
  title: string;
  body: string;
  /** A path inside the app, like `/orders/42`. */
  link: string | null;
  sentAt: string;
  read: boolean;
}

export interface Inbox {
  items: InboxItem[];
  unread: number;
  /** Pass it as `before` to get older ones. */
  next: string | null;
}

export interface Preferences {
  enabled: boolean;
  /** Only what the user has decided. A category that is missing is on. */
  categories: Record<string, boolean>;
}

/** The `data` part of a push. FCM allows only strings here. */
export interface PushData {
  id: string;
  user: string;
  category: string;
  link?: string;
}
