/** Stands in for `react-native` in Node tests (the real package is Flow source); tests inject their own env. */
export const Platform = { OS: 'ios', Version: '27.0', constants: {} };
export const AppState = { addEventListener: () => ({ remove() {} }) };
