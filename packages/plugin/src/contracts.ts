import type { WorkspaceRef, AgentRef, ProjectRef, TerminalRef } from "./refs.js";
import type { PluginText } from "./text.js";
import type { JsonValue } from "@getpaseo/protocol/agent-types";
import type { PluginSerializableIcon } from "./icons.js";
import type { PluginRpcContract } from "./rpc.js";

export interface PluginTheme {
  readonly appearance: "light" | "dark";
  readonly colors: {
    readonly surfaceSidebar: string;
    readonly surfaceCode: string;
    readonly surface0: string;
    readonly surface1: string;
    readonly surface2: string;
    readonly surface3: string;
    readonly surfaceDisabled: string;
    readonly foregroundDisabled: string;
    readonly borderDisabled: string;
    readonly surfaceHover: string;
    readonly surfaceActive: string;
    readonly surfaceSelected: string;
    readonly accentHover: string;
    readonly accentActive: string;
    readonly accentTint: string;
    readonly destructiveHover: string;
    readonly ring: string;
    readonly topEdgeHighlight: string;
    readonly statusDotSuccess: string;
    readonly statusDotWarning: string;
    readonly statusDotDanger: string;
    readonly statusDotRunning: string;
    readonly border: string;
    readonly borderStrong: string;
    readonly foreground: string;
    readonly foregroundMuted: string;
    readonly foregroundSubtle: string;
    readonly accent: string;
    readonly accentText: string;
    readonly accentForeground: string;
    readonly destructive: string;
    readonly destructiveForeground: string;
    readonly statusSuccess: string;
    readonly statusSuccessTint: string;
    readonly statusWarning: string;
    readonly statusWarningTint: string;
    readonly statusDanger: string;
    readonly statusDangerTint: string;
    readonly statusInfo: string;
    readonly statusInfoTint: string;
  };
  readonly radius: {
    readonly sm: number;
    readonly control: number;
    readonly panel: number;
    readonly sheet: number;
    readonly pill: number;
  };
  readonly spacing: {
    readonly 1: number;
    readonly 2: number;
    readonly 3: number;
    readonly 4: number;
    readonly 6: number;
  };
  readonly fontSize: {
    readonly xs: number;
    readonly sm: number;
    readonly ui: number;
    readonly base: number;
    readonly code: number;
  };
  readonly fontFamily: {
    readonly ui: string;
    readonly mono: string;
  };
}

export type WorkspaceIndicator = "needs_input" | "failed" | "running" | "attention" | "done";

export interface PluginAgentActivitySnapshot {
  readonly effectiveBucket: WorkspaceIndicator;
  readonly delegated: {
    readonly running: number;
    readonly needsInput: number;
    readonly waitingCallbacks: number;
  };
  readonly plugins: {
    readonly running: number;
    readonly needsInput: number;
  };
}

export interface PluginWorkspaceSnapshot {
  readonly ref: WorkspaceRef;
  readonly hostId: string;
  readonly project: ProjectRef;
  readonly pinnedAt: string | null;
  readonly labels: readonly string[];
  readonly background: boolean;
  readonly branch: string | null;
  /** Null when an older host has not supplied the workspace creation time. */
  readonly createdAt: string | null;
  readonly lastPromptAt: string | null;
  readonly parentAgent: AgentRef | null;
  /**
   * The workspace whose agent created this one, on the same host. Null when the host records no
   * parent, as for root workspaces. The parent may be archived, so `useWorkspace` can return null.
   */
  readonly parentWorkspace: WorkspaceRef | null;
  readonly indicator: WorkspaceIndicator;
  readonly indicatorLabel: string | null;
  readonly id: string;
  readonly projectId: string;
  readonly projectDisplayName: string;
  readonly projectRootPath: string;
  readonly directory: string;
  readonly projectKind: "git" | "non_git" | "directory";
  readonly kind: "directory" | "local_checkout" | "checkout" | "worktree";
  readonly name: string;
  readonly title: string | null;
  /** Raw daemon status; prefer indicator for presentation. */
  readonly status: "needs_input" | "failed" | "running" | "attention" | "done";
  readonly statusEnteredAt: string | null;
  readonly archivingAt: string | null;
  readonly diffStat: { readonly additions: number; readonly deletions: number } | null;
  /** Structured data stored on the workspace. */
  readonly metadata: Readonly<Record<string, JsonValue>>;
}

export interface PluginAgentSnapshot {
  readonly ref: AgentRef;
  readonly hostId: string;
  readonly workspace: WorkspaceRef;
  readonly parentAgent: AgentRef | null;
  readonly id: string;
  readonly workspaceId: string;
  readonly provider: string;
  readonly status: "initializing" | "idle" | "running" | "error" | "closed";
  /** Shells and monitors the agent left running after its turn. 0 when none are live. */
  readonly backgroundWork: { readonly count: number };
  /** A helper hidden from tabs, lists and attention. Fixed at creation. */
  readonly background: boolean;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly lastActivityAt: string;
  readonly title: string | null;
  readonly cwd: string;
  readonly model: string | null;
  readonly currentModeId: string | null;
  readonly thinkingOptionId: string | null;
  readonly requiresAttention: boolean;
  readonly attentionReason: "finished" | "error" | "permission" | null;
  readonly parentAgentId: string | null;
  readonly labels: Readonly<Record<string, string>>;
  /** Structured data plugins store on the agent. */
  readonly metadata: Readonly<Record<string, JsonValue>>;
  readonly activity?: PluginAgentActivitySnapshot;
}

export interface PluginThemeColors {
  background: string;
  foreground: string;
  raised: string;
  control: string;
  border: string;
  accent?: string;
  mutedForeground: string;
  ring: string;
  sidebar?: string;
  sidebarHover?: string;
  sidebarSelected?: string;
  surface3?: string;
  surface4?: string;
  foregroundExtraMuted?: string;
}

export interface PluginThemeContribution<Text extends PluginText = string> {
  id: string;
  name: Text;
  appearance: "light" | "dark";
  colors: PluginThemeColors;
}

export interface PluginAttachmentSourceContribution<Text extends PluginText = string> {
  id: string;
  title: Text;
  icon: PluginSerializableIcon;
  pickerTitle: Text;
  searchPlaceholder: Text;
  search: PluginRpcContract;
}

export type PluginTimelineData = JsonValue;

export interface PluginTimelineItem {
  type: "plugin";
  id?: string;
  kind: string;
  version: number;
  data: PluginTimelineData;
}

export interface PluginTimelineTransformResult {
  items: PluginTimelineItem[];
}

export type PluginCleanup = () => void | Promise<void>;

export interface PluginProjectSnapshot {
  readonly ref: ProjectRef;
  readonly hostId: string;
  readonly displayName: string;
  readonly rootPath: string;
  readonly kind: PluginWorkspaceSnapshot["projectKind"];
  readonly iconRevision: string | null;
}

export interface PluginTerminalSnapshot {
  readonly ref: TerminalRef;
  readonly hostId: string;
  readonly workspace: WorkspaceRef;
  readonly title: string;
  readonly isScript: boolean;
  /** Null for terminals owned by workers started before timestamps were tracked. */
  readonly createdAt: string | null;
}
