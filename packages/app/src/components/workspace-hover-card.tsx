import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type PropsWithChildren,
  type ReactElement,
  type ReactNode,
} from "react";
import { Text, View } from "react-native";
import { useTranslation } from "react-i18next";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import {
  Check,
  Copy,
  ExternalLink,
  FileDiff,
  Folder,
  GitBranch,
  Server,
} from "lucide-react-native";
import { getForgePresentation, normalizeForge } from "@/git/forge";
import { ForgeBrandIcon } from "@/git/forge-icon";
import type { Theme } from "@/styles/theme";
import { DiffStat } from "@/components/diff-stat";
import { Pressable } from "react-native";
import type { GestureResponderEvent } from "react-native";
import type { SidebarWorkspaceEntry } from "@/hooks/use-sidebar-workspaces-list";
import type { PrHint } from "@/git/use-pr-status-query";
import { openExternalUrl } from "@/utils/open-external-url";
import { copyToClipboard } from "@/utils/copy-to-clipboard";
import { PrBadge } from "@/components/sidebar-workspace-list";
import { useIsCompactFormFactor } from "@/constants/layout";
import {
  HoverCard,
  HoverCardContent,
  HoverCardTrigger,
  useHoverCardOpen,
} from "@/components/ui/hover-card";
import { getHostRuntimeStore, useHosts } from "@/runtime/host-runtime";
import {
  COUNTED_CHECK_PRESENTATIONS,
  countCheckPresentations,
  type CountedCheckPresentation,
} from "@/git/check-presentation";
import { formatCheckPresentationCountsLabel } from "@/git/check-presentation-copy";
import { CheckPresentationIcon, getCheckPresentationTone } from "@/git/check-presentation.view";
import { buildForgeChecksUrl } from "@/git/forge-url";

const HOVER_CARD_WIDTH = 280;
export const WORKSPACE_HOVER_OPEN_DELAY_MS = 260;
const RECAP_CACHE_TTL_MS = 30_000;
const MAX_RECAP_CACHE_ENTRIES = 120;
const MAX_HOVER_TOPICS = 3;

interface SessionRecapTopicItem {
  seq: number;
  title: string;
}

interface SessionRecapSnapshot {
  recap: string | null;
  topics: readonly SessionRecapTopicItem[];
}

interface RecapCacheEntry {
  value: SessionRecapSnapshot;
  expiresAt: number;
}

const recapCache = new Map<string, RecapCacheEntry>();

export function clearWorkspaceHoverRecapCache(): void {
  recapCache.clear();
}

function readCachedRecap(cacheKey: string): SessionRecapSnapshot | null {
  const entry = recapCache.get(cacheKey);
  if (!entry) return null;
  if (entry.expiresAt <= Date.now()) {
    recapCache.delete(cacheKey);
    return null;
  }
  return entry.value;
}

function writeCachedRecap(cacheKey: string, value: SessionRecapSnapshot): void {
  if (recapCache.size >= MAX_RECAP_CACHE_ENTRIES) {
    const oldestKey = recapCache.keys().next().value;
    if (oldestKey !== undefined) recapCache.delete(oldestKey);
  }
  recapCache.set(cacheKey, {
    value,
    expiresAt: Date.now() + RECAP_CACHE_TTL_MS,
  });
}

function normalizeRecapTopics(
  topics: readonly { seq: number; title: string }[] | undefined,
): SessionRecapTopicItem[] {
  if (!topics || topics.length === 0) return [];
  const seen = new Set<string>();
  const unique: SessionRecapTopicItem[] = [];
  for (const topic of topics) {
    const title = topic.title.trim();
    if (!title || seen.has(title)) continue;
    seen.add(title);
    unique.push({ seq: topic.seq, title });
  }
  return unique.slice(-MAX_HOVER_TOPICS);
}

function useWorkspaceSessionRecap(
  serverId: string,
  workspaceId: string,
): SessionRecapSnapshot | null {
  const cacheKey = `${serverId}:${workspaceId}`;
  const [snapshot, setSnapshot] = useState<SessionRecapSnapshot | null>(() =>
    readCachedRecap(cacheKey),
  );

  useEffect(() => {
    const cached = readCachedRecap(cacheKey);
    if (cached) {
      setSnapshot(cached);
      return;
    }

    const client = getHostRuntimeStore().getClient(serverId);
    if (!client || typeof client.getSessionRecap !== "function") {
      setSnapshot(null);
      return;
    }

    const controller = new AbortController();
    let cancelled = false;

    void client
      .getSessionRecap({ workspaceId, signal: controller.signal })
      .then((payload) => {
        if (cancelled) return;
        const next: SessionRecapSnapshot = {
          recap: payload.recap?.trim() || null,
          topics: normalizeRecapTopics(payload.topics),
        };
        writeCachedRecap(cacheKey, next);
        setSnapshot(next);
      })
      .catch(() => {
        // Recap is progressive enhancement; metadata below still renders cleanly.
      });

    return () => {
      cancelled = true;
      controller.abort();
    };
  }, [cacheKey, serverId, workspaceId]);

  return snapshot;
}

interface WorkspaceHoverCardProps {
  workspace: SidebarWorkspaceEntry;
  prHint: PrHint | null;
  isActive?: boolean;
  isDragging: boolean;
  disabled?: boolean;
}

export function WorkspaceHoverCard({
  workspace,
  prHint,
  isActive = false,
  isDragging,
  disabled = false,
  children,
}: PropsWithChildren<WorkspaceHoverCardProps>): ReactNode {
  const isCompact = useIsCompactFormFactor();
  const [pressedSuppressed, setPressedSuppressed] = useState(false);
  const [intentReady, setIntentReady] = useState(false);
  const openTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const clearOpenTimer = useCallback(() => {
    if (openTimerRef.current) {
      clearTimeout(openTimerRef.current);
      openTimerRef.current = null;
    }
  }, []);

  const isSuppressed = isActive || isDragging || disabled || pressedSuppressed;

  useEffect(() => {
    if (isSuppressed) {
      clearOpenTimer();
      setIntentReady(false);
    }
  }, [clearOpenTimer, isSuppressed]);

  useEffect(() => clearOpenTimer, [clearOpenTimer]);

  const handlePointerEnter = useCallback(() => {
    if (isSuppressed) return;
    clearOpenTimer();
    openTimerRef.current = setTimeout(() => {
      openTimerRef.current = null;
      setIntentReady(true);
    }, WORKSPACE_HOVER_OPEN_DELAY_MS);
  }, [clearOpenTimer, isSuppressed]);

  const handlePointerLeave = useCallback(() => {
    clearOpenTimer();
    setPressedSuppressed(false);
  }, [clearOpenTimer]);

  const handlePointerDown = useCallback(() => {
    clearOpenTimer();
    setPressedSuppressed(true);
    setIntentReady(false);
  }, [clearOpenTimer]);

  const handleCardClosed = useCallback(() => {
    setIntentReady(false);
  }, []);

  if (isCompact) {
    return children;
  }

  return (
    <HoverCard disabled={isSuppressed}>
      <HoverCardTrigger>
        <View
          collapsable={false}
          onPointerEnter={handlePointerEnter}
          onPointerLeave={handlePointerLeave}
          onPointerDown={handlePointerDown}
        >
          {children}
        </View>
      </HoverCardTrigger>
      <HoverCardDelayedContent
        intentReady={intentReady}
        onClosed={handleCardClosed}
        workspace={workspace}
        prHint={prHint}
      />
    </HoverCard>
  );
}

function HoverCardDelayedContent({
  intentReady,
  onClosed,
  workspace,
  prHint,
}: {
  intentReady: boolean;
  onClosed: () => void;
  workspace: SidebarWorkspaceEntry;
  prHint: PrHint | null;
}): ReactElement | null {
  const { t } = useTranslation();
  const open = useHoverCardOpen();

  useEffect(() => {
    if (!open) {
      onClosed();
    }
  }, [onClosed, open]);

  if (!open || !intentReady) {
    return null;
  }

  return (
    <HoverCardContent
      placement="right"
      role="menu"
      accessibilityLabel={t("workspace.hoverCard.scriptsAccessibility")}
      testID="workspace-hover-card"
      style={styles.card}
    >
      <WorkspaceHoverCardContent workspace={workspace} prHint={prHint} />
    </HoverCardContent>
  );
}

function WorkspaceHoverCardContent({
  workspace,
  prHint,
}: {
  workspace: SidebarWorkspaceEntry;
  prHint: PrHint | null;
}): ReactElement {
  const { t } = useTranslation();
  const sessionRecap = useWorkspaceSessionRecap(workspace.serverId, workspace.workspaceId);
  const hasRecap = Boolean(sessionRecap?.recap);
  const hasTopics = Boolean(sessionRecap && sessionRecap.topics.length > 0);
  const showRecapSection = hasRecap || hasTopics;

  return (
    <>
      <View style={styles.cardHeader}>
        <Text style={styles.cardTitle} testID="hover-card-workspace-name">
          {workspace.name}
        </Text>
      </View>
      {showRecapSection ? (
        <>
          <View style={styles.recapSection} testID="hover-card-recap-section">
            {hasRecap ? (
              <>
                <Text style={styles.recapLabel}>{t("workspace.hoverCard.recapTitle")}</Text>
                <Text style={styles.recapText} numberOfLines={3} testID="hover-card-recap-text">
                  {sessionRecap?.recap}
                </Text>
              </>
            ) : null}
            {hasTopics ? (
              <View style={styles.topicsBlock}>
                {!hasRecap ? (
                  <Text style={styles.recapLabel}>{t("workspace.hoverCard.topicsTitle")}</Text>
                ) : null}
                <View style={styles.topicsRow} testID="hover-card-recap-topics">
                  {sessionRecap?.topics.map((topic) => (
                    <View
                      key={`${topic.seq}:${topic.title}`}
                      style={styles.topicPill}
                      testID="hover-card-recap-topic-pill"
                    >
                      <Text style={styles.topicPillText} numberOfLines={1}>
                        {topic.title}
                      </Text>
                    </View>
                  ))}
                </View>
              </View>
            ) : null}
          </View>
          <View style={styles.recapSeparator} />
        </>
      ) : null}
      {prHint ? <PrBadge hint={prHint} style={styles.cardInfoRow} /> : null}
      {workspace.diffStat ? (
        <View style={styles.cardInfoRow}>
          <ThemedFileDiff size={12} uniProps={foregroundMutedColorMapping} />
          <DiffStat
            additions={workspace.diffStat.additions}
            deletions={workspace.diffStat.deletions}
          />
        </View>
      ) : null}
      <HostRow serverId={workspace.serverId} />
      {workspace.currentBranch ? (
        <CopyableInfoRow
          icon={ThemedGitBranch}
          value={workspace.currentBranch}
          copyValue={workspace.currentBranch}
          copyLabel={t("workspace.hoverCard.copyBranchName")}
          testID="hover-card-workspace-branch"
        />
      ) : null}
      {workspace.workspaceDirectoryLabel ? (
        <CopyableInfoRow
          icon={ThemedFolder}
          value={workspace.workspaceDirectoryLabel}
          copyValue={workspace.workspaceDirectory}
          copyLabel={t("workspace.hoverCard.copyPath")}
          testID="hover-card-workspace-cwd"
        />
      ) : null}
      {prHint?.checks && prHint.checks.length > 0 ? (
        <>
          <View style={styles.separator} />
          <ChecksSummaryPressable checks={prHint.checks} url={prHint.url} forge={prHint.forge} />
        </>
      ) : null}
    </>
  );
}

const ThemedGitBranch = withUnistyles(GitBranch);
const ThemedFolder = withUnistyles(Folder);
const ThemedServer = withUnistyles(Server);
const ThemedFileDiff = withUnistyles(FileDiff);

type CardInfoIcon = React.ComponentType<React.ComponentProps<typeof ThemedGitBranch>>;

function HostRow({ serverId }: { serverId: string }): ReactElement | null {
  const hosts = useHosts();
  const host = hosts.find((h) => h.serverId === serverId);
  const label = host?.label?.trim() || serverId;

  return <InfoRow icon={ThemedServer} value={label} testID="hover-card-workspace-host" />;
}

const ThemedExternalLink = withUnistyles(ExternalLink);
const ThemedCopy = withUnistyles(Copy);
const ThemedCheck = withUnistyles(Check);

const foregroundColorMapping = (theme: Theme) => ({ color: theme.colors.foreground });
const foregroundMutedColorMapping = (theme: Theme) => ({ color: theme.colors.foregroundMuted });

function InfoRow({
  icon: Icon,
  value,
  testID,
}: {
  icon: CardInfoIcon;
  value: string;
  testID: string;
}) {
  return (
    <View style={styles.cardInfoRow}>
      <Icon size={12} uniProps={foregroundMutedColorMapping} />
      <Text style={styles.cardInfoText} numberOfLines={1} testID={testID}>
        {value}
      </Text>
    </View>
  );
}

function renderChecksSummaryForgeIcon(icon: string, iconUniProps: typeof foregroundColorMapping) {
  return <ForgeBrandIcon iconKind={icon} size={12} uniProps={iconUniProps} />;
}

function CopyableInfoRow({
  icon: Icon,
  value,
  copyValue,
  copyLabel,
  testID,
}: {
  icon: CardInfoIcon;
  value: string;
  copyValue: string;
  copyLabel: string;
  testID: string;
}) {
  const [isHovered, setIsHovered] = useState(false);
  const [copied, setCopied] = useState(false);

  const handlePressIn = useCallback((event: GestureResponderEvent) => {
    event.stopPropagation();
  }, []);

  const handlePress = useCallback(() => {
    void copyToClipboard(copyValue);
    setCopied(true);
    setTimeout(() => {
      setCopied(false);
    }, 2000);
  }, [copyValue]);

  const handleHoverIn = useCallback(() => setIsHovered(true), []);
  const handleHoverOut = useCallback(() => setIsHovered(false), []);

  let iconUniProps = foregroundMutedColorMapping;
  if (copied || isHovered) {
    iconUniProps = foregroundColorMapping;
  }
  const textStyle =
    copied || isHovered ? [styles.cardInfoText, styles.cardInfoTextHovered] : styles.cardInfoText;

  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={copyLabel}
      style={styles.cardInfoRow}
      hitSlop={4}
      onPressIn={handlePressIn}
      onPress={handlePress}
      onHoverIn={handleHoverIn}
      onHoverOut={handleHoverOut}
    >
      {(() => {
        if (copied) {
          return <ThemedCheck size={12} uniProps={iconUniProps} />;
        }
        if (isHovered) {
          return <ThemedCopy size={12} uniProps={iconUniProps} />;
        }
        return <Icon size={12} uniProps={iconUniProps} />;
      })()}
      <Text style={textStyle} numberOfLines={1} testID={testID}>
        {value}
      </Text>
    </Pressable>
  );
}

function ChecksSummaryPill({
  count,
  presentation,
}: {
  count: number;
  presentation: CountedCheckPresentation;
}) {
  if (count === 0) return null;
  return (
    <View style={styles.checksSummaryPill}>
      <CheckPresentationIcon presentation={presentation} size={12} />
      <Text style={checksSummaryTextStyle(presentation)}>{count}</Text>
    </View>
  );
}

function checksSummaryTextStyle(presentation: CountedCheckPresentation) {
  const tone = getCheckPresentationTone(presentation);
  if (tone === "success") return styles.checksStatusTextPassed;
  if (tone === "danger") return styles.checksStatusTextFailed;
  if (tone === "warning") return styles.checksStatusTextPending;
  return styles.checksStatusTextMuted;
}

function ChecksSummaryContent({
  checks,
  forge,
  hovered,
}: {
  checks: NonNullable<PrHint["checks"]>;
  forge: PrHint["forge"];
  hovered: boolean;
}) {
  const { t } = useTranslation();
  const counts = countCheckPresentations(checks);

  const labelStyle = hovered
    ? [styles.checksSummaryLabel, styles.checksSummaryLabelHovered]
    : styles.checksSummaryLabel;
  const iconUniProps = hovered ? foregroundColorMapping : foregroundMutedColorMapping;
  const icon = getForgePresentation(normalizeForge(forge)).icon;

  return (
    <>
      {hovered ? (
        <ThemedExternalLink size={12} uniProps={iconUniProps} />
      ) : (
        renderChecksSummaryForgeIcon(icon, iconUniProps)
      )}
      <Text style={labelStyle}>{t("workspace.git.pr.sections.checks")}</Text>
      <View style={styles.checksSummaryCounts}>
        {COUNTED_CHECK_PRESENTATIONS.map((presentation) => (
          <ChecksSummaryPill
            key={presentation}
            count={counts[presentation]}
            presentation={presentation}
          />
        ))}
      </View>
    </>
  );
}

function ChecksSummaryPressable({
  checks,
  forge,
  url,
}: {
  checks: NonNullable<PrHint["checks"]>;
  forge: PrHint["forge"];
  url: string;
}) {
  const { t } = useTranslation();
  const counts = countCheckPresentations(checks);
  const accessibilityLabel = formatCheckPresentationCountsLabel(
    counts,
    t("workspace.git.pr.sections.checks"),
    t,
  );
  const handlePress = useCallback(() => {
    void openExternalUrl(buildForgeChecksUrl(forge, url) ?? url);
  }, [forge, url]);

  const renderChildren = useCallback(
    ({ hovered }: { pressed: boolean; hovered?: boolean }) => (
      <ChecksSummaryContent checks={checks} forge={forge} hovered={Boolean(hovered)} />
    ),
    [checks, forge],
  );

  return (
    <Pressable
      accessibilityLabel={accessibilityLabel}
      accessibilityRole="link"
      style={checksSummaryPressableStyle}
      onPress={handlePress}
    >
      {renderChildren}
    </Pressable>
  );
}

function checksSummaryPressableStyle({ hovered = false }: { pressed: boolean; hovered?: boolean }) {
  return [styles.checksSummaryRow, hovered && styles.listRowHovered];
}

const styles = StyleSheet.create((theme) => ({
  card: {
    backgroundColor: theme.colors.surface1,
    borderWidth: 1,
    borderColor: theme.colors.borderAccent,
    borderRadius: theme.borderRadius.lg,
    paddingTop: theme.spacing[2],
    width: HOVER_CARD_WIDTH,
    shadowColor: "#000",
    shadowOffset: { width: 0, height: 4 },
    shadowOpacity: 0.2,
    shadowRadius: 8,
    elevation: 8,
  },
  cardHeader: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[2],
    paddingHorizontal: theme.spacing[3],
    paddingBottom: theme.spacing[2],
  },
  cardTitle: {
    color: theme.colors.foreground,
    fontSize: theme.fontSize.base,
    fontWeight: theme.fontWeight.normal,
    flex: 1,
    minWidth: 0,
  },
  recapSection: {
    paddingHorizontal: theme.spacing[3],
    paddingBottom: theme.spacing[2],
    gap: theme.spacing[1.5],
  },
  recapLabel: {
    color: theme.colors.foregroundExtraMuted,
    fontSize: 10.5,
    fontWeight: theme.fontWeight.medium,
    letterSpacing: 0.3,
  },
  recapText: {
    color: theme.colors.foreground,
    fontSize: theme.fontSize.sm,
    lineHeight: 17,
    opacity: 0.9,
  },
  topicsBlock: {
    gap: theme.spacing[1],
  },
  topicsRow: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: theme.spacing[1],
  },
  topicPill: {
    maxWidth: "100%",
    paddingHorizontal: theme.spacing[1.5],
    paddingVertical: 2,
    borderRadius: theme.borderRadius.sm,
    backgroundColor: theme.colors.surface2,
    borderWidth: 1,
    borderColor: theme.colors.border,
  },
  topicPillText: {
    color: theme.colors.foregroundMuted,
    fontSize: 11,
    lineHeight: 14,
  },
  recapSeparator: {
    height: 1,
    backgroundColor: theme.colors.border,
    marginBottom: theme.spacing[2],
  },
  cardInfoRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[1.5],
    paddingHorizontal: theme.spacing[3],
    paddingBottom: theme.spacing[2],
  },
  cardInfoText: {
    flex: 1,
    minWidth: 0,
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
    fontWeight: theme.fontWeight.normal,
  },
  cardInfoTextHovered: {
    color: theme.colors.foreground,
  },
  separator: {
    height: 1,
    backgroundColor: theme.colors.border,
  },
  listRowHovered: {
    backgroundColor: theme.colors.surface2,
  },
  checksSummaryRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[1.5],
    paddingHorizontal: theme.spacing[3],
    paddingVertical: 6,
    minHeight: 28,
  },
  checksSummaryLabel: {
    fontSize: theme.fontSize.sm,
    fontWeight: theme.fontWeight.normal,
    color: theme.colors.foregroundMuted,
  },
  checksSummaryLabelHovered: {
    color: theme.colors.foreground,
  },
  checksSummaryCounts: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[2],
    flex: 1,
    justifyContent: "flex-end",
  },
  checksSummaryPill: {
    flexDirection: "row",
    alignItems: "center",
    gap: 3,
  },
  checksStatusTextFailed: {
    fontSize: theme.fontSize.sm,
    fontWeight: theme.fontWeight.normal,
    color: theme.colors.statusDanger,
  },
  checksStatusTextPending: {
    fontSize: theme.fontSize.sm,
    fontWeight: theme.fontWeight.normal,
    color: theme.colors.statusWarning,
  },
  checksStatusTextPassed: {
    fontSize: theme.fontSize.sm,
    fontWeight: theme.fontWeight.normal,
    color: theme.colors.statusSuccess,
  },
  checksStatusTextMuted: {
    fontSize: theme.fontSize.sm,
    fontWeight: theme.fontWeight.normal,
    color: theme.colors.foregroundMuted,
  },
}));
