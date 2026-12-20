import type { ReactNode } from "react";
import { View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { markdownCopyImageSourcesDataSet } from "@/assistant-selection-copy/markup";
import { isWeb } from "@/constants/platform";
import { density } from "@/styles/density";

const STREAM_TAIL_DATASET = { paseoStreamTail: "true" } as const;

/** Stacks Markdown blocks rendered as separate views with the same gap the text puts between its blocks. */
export function MarkdownBlockStack({
  imageSources,
  streamingTail = false,
  children,
}: {
  imageSources?: Record<string, string>;
  streamingTail?: boolean;
  children: ReactNode;
}) {
  const imageDataSet = isWeb && imageSources ? markdownCopyImageSourcesDataSet(imageSources) : null;
  const dataSet =
    isWeb && streamingTail
      ? imageDataSet
        ? { ...imageDataSet, ...STREAM_TAIL_DATASET }
        : STREAM_TAIL_DATASET
      : (imageDataSet ?? undefined);
  return (
    <View style={styles.stack} dataSet={dataSet}>
      {children}
    </View>
  );
}

const styles = StyleSheet.create({
  stack: { gap: density.blockGap, minWidth: 0 },
});
