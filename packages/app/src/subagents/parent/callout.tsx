import type { ReactElement } from "react";
import { Text, View } from "react-native";
import { useTranslation } from "react-i18next";
import { CornerUpLeft } from "lucide-react-native";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import { CHAT_COLUMN_RAIL_DATASET } from "@/chat-rail";
import { StatusIcon } from "@/components/status-icon";
import { Button } from "@/components/ui/button";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { FOOTER_HEIGHT } from "@/constants/layout";
import type { Theme } from "@/styles/theme";
import { useParentAgent, type ParentAgent } from "./use-parent-agent";

function ParentIcon({
  icon: Icon,
  size,
  color = "",
}: {
  icon: ParentAgent["icon"];
  size: number;
  color?: string;
}) {
  return <Icon size={size} color={color} />;
}

const ThemedParentIcon = withUnistyles(ParentIcon);
const ICON_SIZE = 16;
const foregroundColorMapping = (theme: Theme) => ({ color: theme.colors.foreground });

/** Stands in the composer's place on a subagent shown without one: who the parent is, and the way back. */
export function ParentAgentCallout({
  serverId,
  parentAgentId,
}: {
  serverId: string;
  parentAgentId: string;
}): ReactElement {
  const { t } = useTranslation();
  const parent = useParentAgent(serverId, parentAgentId);
  const label = parent.label ?? t("subagents.parent.parentAgent");
  const tooltipText = parent.tooltip.trim();

  return (
    <View style={styles.rail} dataSet={CHAT_COLUMN_RAIL_DATASET}>
      <View style={styles.callout} testID="parent-agent-callout">
        <Tooltip
          delayDuration={400}
          enabledOnDesktop={Boolean(tooltipText)}
          enabledOnMobile={false}
        >
          <TooltipTrigger asChild>
            <View style={styles.identity} accessibilityLabel={tooltipText || label}>
              <StatusIcon statusBucket={parent.statusBucket} size={ICON_SIZE} backdrop="surface1">
                <ThemedParentIcon
                  icon={parent.icon}
                  size={ICON_SIZE}
                  uniProps={foregroundColorMapping}
                />
              </StatusIcon>
              <Text style={styles.title} numberOfLines={1}>
                {label}
              </Text>
            </View>
          </TooltipTrigger>
          {tooltipText ? (
            <TooltipContent
              side="top"
              align="start"
              offset={8}
              testID="parent-agent-callout-tooltip"
            >
              <Text style={styles.tooltipText}>{tooltipText}</Text>
            </TooltipContent>
          ) : null}
        </Tooltip>
        <Button
          variant="secondary"
          leftIcon={CornerUpLeft}
          onPress={parent.open}
          testID="parent-agent-callout-open"
        >
          {t("subagents.parent.openParent")}
        </Button>
      </View>
    </View>
  );
}

const styles = StyleSheet.create((theme) => ({
  // The composer's rail, so the callout sits where the composer would.
  rail: {
    minHeight: FOOTER_HEIGHT,
    alignItems: "center",
    width: "100%",
    paddingHorizontal: theme.spacing[4],
    paddingBottom: theme.spacing[4],
  },
  callout: {
    width: "100%",
    maxWidth: theme.contentMaxWidth,
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[3],
    backgroundColor: theme.colors.surface1,
    borderWidth: theme.borderWidth[1],
    borderColor: theme.colors.borderAccent,
    borderRadius: theme.borderRadius["2xl"],
    padding: theme.spacing[3],
    paddingRight: { xs: theme.spacing[3], md: theme.spacing[4] },
  },
  // Shrinks before the button does, so Open parent never wraps or leaves the row.
  identity: {
    flex: 1,
    minWidth: 0,
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[3],
  },
  title: {
    flex: 1,
    minWidth: 0,
    fontSize: theme.fontSize.base,
    fontWeight: theme.fontWeight.medium,
    color: theme.colors.foreground,
  },
  tooltipText: {
    fontSize: theme.fontSize.base,
    color: theme.colors.foreground,
  },
}));
