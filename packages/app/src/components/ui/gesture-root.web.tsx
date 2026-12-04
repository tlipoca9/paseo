// Web uses ordinary DOM scrolling without native gesture detectors. Keep
// react-native-gesture-handler out of cold-boot web/desktop entry chunks.
export { View as GestureRoot } from "react-native";
