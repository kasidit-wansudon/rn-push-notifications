# rn-push-notifications

React Native push notification manager supporting Firebase Cloud Messaging (FCM) and Apple Push Notification service (APNs).

## Features
- FCM integration for Android
- APNs integration for iOS
- Local notifications with scheduling
- Deep-link routing from notification tap
- Notification preferences management
- Badge count management

## Tech Stack
- React Native 0.74+
- @react-native-firebase/messaging
- @notifee/react-native
- TypeScript

## Database Schema

```sql
-- Device push tokens
CREATE TABLE push_tokens (
  id         BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  user_id    BIGINT UNSIGNED NOT NULL,
  token      VARCHAR(512) NOT NULL,
  platform   ENUM('ios','android') NOT NULL,
  is_active  TINYINT(1) DEFAULT 1,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
);

-- Notification log
CREATE TABLE notification_logs (
  id           BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  user_id      BIGINT UNSIGNED NOT NULL,
  title        VARCHAR(255) NOT NULL,
  body         TEXT,
  data         JSON,
  status       ENUM('sent','delivered','failed') DEFAULT 'sent',
  sent_at      TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);

-- Notification preferences
CREATE TABLE notification_preferences (
  id           BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  user_id      BIGINT UNSIGNED NOT NULL UNIQUE,
  push_enabled TINYINT(1) DEFAULT 1,
  categories   JSON,
  updated_at   TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
);
```

## API Reference

| Method | Endpoint | Description |
|--------|----------|-------------|
| POST | /api/v1/push/register | Register device push token |
| DELETE | /api/v1/push/token/:token | Unregister token |
| POST | /api/v1/push/send | Send push to user |
| POST | /api/v1/push/broadcast | Broadcast to all users |
| GET  | /api/v1/push/logs | Get notification history |
| GET  | /api/v1/push/preferences | Get notification preferences |
| PUT  | /api/v1/push/preferences | Update preferences |

## Quick Start
```bash
./init.sh
npm install
```
