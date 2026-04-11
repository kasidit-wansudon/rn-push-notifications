#!/bin/bash
# init.sh — Scaffold React Native push notification project
set -e
echo "Scaffolding rn-push-notifications..."
mkdir -p src/services
mkdir -p src/handlers
mkdir -p src/utils
mkdir -p src/types
mkdir -p __tests__

cat > package.json << 'EOF'
{
  "name": "rn-push-notifications",
  "version": "0.1.0",
  "private": true,
  "scripts": {
    "android": "react-native run-android",
    "ios": "react-native run-ios",
    "test": "jest"
  },
  "dependencies": {
    "react": "18.2.0",
    "react-native": "0.74.0",
    "@react-native-firebase/app": "^20.0.0",
    "@react-native-firebase/messaging": "^20.0.0",
    "@notifee/react-native": "^7.8.0"
  },
  "devDependencies": {
    "typescript": "^5.3.0",
    "@types/react": "^18.2.0"
  }
}
EOF

cat > .gitignore << 'EOF'
node_modules/
.env
android/app/google-services.json
ios/GoogleService-Info.plist
*.log
EOF

echo "✅ rn-push-notifications scaffold complete!"
