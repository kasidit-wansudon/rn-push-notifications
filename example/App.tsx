// A screen with everything the library does. Copy what you need.
import { useEffect, useState } from 'react';
import { Button, ScrollView, StyleSheet, Switch, Text, View } from 'react-native';
import { usePush, type InboxItem, type Push } from '../src';

export function NotificationsScreen({ push }: { push: Push }) {
  const { permission, unread, preferences } = usePush(push);
  const [items, setItems] = useState<InboxItem[]>([]);
  const [problem, setProblem] = useState('');

  // `unread` changes when a push arrives or something was read elsewhere: time to look again.
  useEffect(() => {
    push.inbox().then((inbox) => setItems(inbox.items), (error: Error) => setProblem(error.message));
  }, [push, unread]);

  const mute = (category: string, on: boolean) => {
    setProblem('');
    push.setPreferences({ categories: { [category]: on } }).catch((error: Error) => setProblem(error.message));
  };

  return (
    <ScrollView contentContainerStyle={styles.page}>
      {permission === 'undetermined' && (
        <View style={styles.card}>
          <Text>We tell you when your order is on its way. Nothing else, unless you want offers.</Text>
          <Button title="Turn on notifications" onPress={() => void push.askPermission()} />
        </View>
      )}
      {permission === 'denied' && <Text>Notifications are switched off in the settings of your phone.</Text>}
      {problem !== '' && <Text accessibilityRole="alert">{problem}</Text>}

      {(['orders', 'offers'] as const).map((category) => (
        <View key={category} style={styles.row}>
          <Text>{category === 'orders' ? 'Orders' : 'Offers'}</Text>
          <Switch
            accessibilityLabel={category}
            disabled={!preferences}
            value={!!preferences && preferences.enabled && preferences.categories[category] !== false}
            onValueChange={(on) => mute(category, on)}
          />
        </View>
      ))}
      <Button title="Remind me every Monday at nine" onPress={() => void push.setReminders([
        { id: 'week', category: 'offers', title: 'New week, new pots', body: 'Have a look', link: '/offers', when: { weekly: 1, time: '09:00' } },
      ])} />

      <View style={styles.row}>
        <Text style={styles.title}>{unread === 0 ? 'Inbox' : `Inbox, ${unread} new`}</Text>
        <Button title="Mark all as read" disabled={unread === 0} onPress={() => void push.markRead('all')} />
      </View>
      {items.map((item) => (
        <View key={item.id} style={styles.card}>
          <Text style={!item.read && styles.title}>{item.title}</Text>
          <Text>{item.body}</Text>
        </View>
      ))}
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  page: { padding: 16, gap: 12 },
  row: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center' },
  card: { padding: 12, gap: 6, borderWidth: StyleSheet.hairlineWidth, borderRadius: 8 },
  title: { fontWeight: '600' },
});
