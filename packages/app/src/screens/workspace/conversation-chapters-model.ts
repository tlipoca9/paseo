import type {
  AgentTimelinePromptIndexPayload,
  GetSessionRecapPayload,
} from "@getpaseo/client/internal/daemon-client";

export type ConversationChapterKind = "topic" | "prompt";
export type ConversationChapterPrompt = AgentTimelinePromptIndexPayload["prompts"][number];
export type ConversationChapterTopic = GetSessionRecapPayload["topics"][number];
export type ConversationChapterTopicSource = ConversationChapterTopic["source"];

export interface ConversationChapter {
  readonly id: string;
  readonly seq: number;
  readonly title: string;
  readonly kind: ConversationChapterKind;
  readonly timestamp?: string;
}

export interface BuildConversationChaptersInput {
  readonly topics?: readonly ConversationChapterTopic[] | null;
  readonly prompts?: readonly ConversationChapterPrompt[] | null;
  readonly formatUntitledTurn?: (index: number) => string;
}

const MAX_PROMPT_CHAPTER_TITLE_LENGTH = 72;
const NEAR_PROMPT_SEQ_WINDOW = 2;

function collapseWhitespace(value: string): string {
  return value.replace(/\s+/g, " ").trim();
}

function cleanPromptTitle(preview: string): string {
  const collapsed = collapseWhitespace(preview);
  if (!collapsed) return "";
  if (collapsed.length <= MAX_PROMPT_CHAPTER_TITLE_LENGTH) {
    return collapsed;
  }
  const sliced = collapsed.slice(0, MAX_PROMPT_CHAPTER_TITLE_LENGTH - 1).trimEnd();
  return `${sliced}…`;
}

function topicSourcePriority(source: ConversationChapterTopicSource): number {
  switch (source) {
    case "manual":
      return 3;
    case "living":
    case undefined:
      return 2;
    case "provisional":
      return 1;
    default:
      return 2;
  }
}

function isPreferredTopic(
  candidate: ConversationChapterTopic,
  existing: ConversationChapterTopic | undefined,
): boolean {
  if (!existing) return true;
  const candidatePriority = topicSourcePriority(candidate.source);
  const existingPriority = topicSourcePriority(existing.source);
  if (candidatePriority !== existingPriority) {
    return candidatePriority > existingPriority;
  }
  return candidate.createdAt >= existing.createdAt;
}

function findMatchingPromptIndex(
  sortedPrompts: readonly ConversationChapterPrompt[],
  topicSeq: number,
): number {
  if (sortedPrompts.length === 0) return -1;

  for (let i = 0; i < sortedPrompts.length; i += 1) {
    const current = sortedPrompts[i]!;
    if (current.seq === topicSeq) {
      return i;
    }
    const next = sortedPrompts[i + 1];
    if (next && topicSeq > current.seq && topicSeq < next.seq) {
      return i;
    }
  }

  const first = sortedPrompts[0]!;
  if (topicSeq < first.seq && first.seq - topicSeq <= NEAR_PROMPT_SEQ_WINDOW) {
    return 0;
  }

  const last = sortedPrompts[sortedPrompts.length - 1]!;
  if (topicSeq > last.seq && topicSeq - last.seq <= NEAR_PROMPT_SEQ_WINDOW) {
    return sortedPrompts.length - 1;
  }

  return -1;
}

function defaultUntitledTurn(index: number): string {
  return `Turn ${index}`;
}

export function buildConversationChapters({
  topics,
  prompts,
  formatUntitledTurn = defaultUntitledTurn,
}: BuildConversationChaptersInput): ConversationChapter[] {
  const promptBySeq = new Map<number, ConversationChapterPrompt>();
  for (const prompt of prompts ?? []) {
    if (!Number.isFinite(prompt.seq) || prompt.seq < 0) continue;
    const existing = promptBySeq.get(prompt.seq);
    if (!existing || (!collapseWhitespace(existing.preview) && collapseWhitespace(prompt.preview))) {
      promptBySeq.set(prompt.seq, prompt);
    }
  }
  const sortedPrompts = Array.from(promptBySeq.values()).sort((a, b) => a.seq - b.seq);

  const topicByPromptSeq = new Map<number, ConversationChapterTopic>();
  const standaloneTopicBySeq = new Map<number, ConversationChapterTopic>();

  for (const rawTopic of topics ?? []) {
    if (!Number.isFinite(rawTopic.seq) || rawTopic.seq < 0) continue;
    const cleanTitle = collapseWhitespace(rawTopic.title);
    if (!cleanTitle) continue;
    const normalizedTopic: ConversationChapterTopic = { ...rawTopic, title: cleanTitle };

    const promptIndex = findMatchingPromptIndex(sortedPrompts, normalizedTopic.seq);
    if (promptIndex >= 0) {
      const promptSeq = sortedPrompts[promptIndex]!.seq;
      if (isPreferredTopic(normalizedTopic, topicByPromptSeq.get(promptSeq))) {
        topicByPromptSeq.set(promptSeq, normalizedTopic);
      }
    } else if (isPreferredTopic(normalizedTopic, standaloneTopicBySeq.get(normalizedTopic.seq))) {
      standaloneTopicBySeq.set(normalizedTopic.seq, normalizedTopic);
    }
  }

  const chapters: ConversationChapter[] = [];

  for (let i = 0; i < sortedPrompts.length; i += 1) {
    const prompt = sortedPrompts[i]!;
    const matchedTopic = topicByPromptSeq.get(prompt.seq);
    const cleanedPrompt = cleanPromptTitle(prompt.preview);
    const isAuthoritativeTopic = matchedTopic !== undefined && matchedTopic.source !== "provisional";

    if (isAuthoritativeTopic) {
      chapters.push({
        id: `topic:${prompt.seq}`,
        seq: prompt.seq,
        title: matchedTopic.title,
        kind: "topic",
        timestamp: prompt.timestamp || matchedTopic.createdAt || undefined,
      });
    } else {
      const fallbackTitle = cleanedPrompt || matchedTopic?.title || formatUntitledTurn(i + 1);
      chapters.push({
        id: `prompt:${prompt.seq}`,
        seq: prompt.seq,
        title: fallbackTitle,
        kind: "prompt",
        timestamp: prompt.timestamp || undefined,
      });
    }
  }

  for (const topic of standaloneTopicBySeq.values()) {
    chapters.push({
      id: `topic:${topic.seq}`,
      seq: topic.seq,
      title: topic.title,
      kind: "topic",
      timestamp: topic.createdAt || undefined,
    });
  }

  chapters.sort((a, b) => a.seq - b.seq);
  return chapters;
}

export function resolveActiveChapterSeq(
  chapters: readonly ConversationChapter[],
  activePromptSeq: number | null,
): number | null {
  if (activePromptSeq === null || chapters.length === 0) {
    return null;
  }
  let activeSeq: number | null = null;
  for (const chapter of chapters) {
    if (chapter.seq > activePromptSeq) {
      break;
    }
    activeSeq = chapter.seq;
  }
  return activeSeq;
}
