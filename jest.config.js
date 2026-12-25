// New York changes its clocks, which is where reminders go wrong.
process.env.TZ = 'America/New_York';

module.exports = {
  preset: '@react-native/jest-preset',
  roots: ['<rootDir>/test'],
  transformIgnorePatterns: ['node_modules/(?!(@react-native|react-native|@react-native-firebase|react-native-notify-kit)/)'],
};
