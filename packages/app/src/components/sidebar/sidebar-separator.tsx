import { View } from "react-native";
import { StyleSheet } from "react-native-unistyles";

/**
 * Edge-to-edge separator line for sidebars. Must render outside any horizontally
 * padded container so the line runs the full sidebar width — matching the
 * separator beneath the workspace sidebar's "New agent" header.
 */
export function SidebarSeparator({ testID }: { testID?: string } = {}) {
  return <View style={styles.line} testID={testID} />;
}

const styles = StyleSheet.create((theme) => ({
  line: {
    height: 1,
    marginHorizontal: 12,
    marginVertical: 4,
    backgroundColor: theme.colors.border,
    opacity: 0.45,
  },
}));
