// Production ESM shim over react-native-web for native-only named exports
// imported by cross-platform code (e.g. ToastAndroid on Android branches).
export * from "react-native-web/dist/index.js";

export const ToastAndroid = {
  SHORT: 0,
  LONG: 1,
  TOP: 0,
  BOTTOM: 1,
  CENTER: 2,
  show() {},
  showWithGravity() {},
};
