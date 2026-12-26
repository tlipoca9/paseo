import type {
  AgentTimelinePromptIndexPayload,
  GetSessionRecapPayload,
} from "@getpaseo/client/internal/daemon-client";

export type Prompt = AgentTimelinePromptIndexPayload["prompts"][number];
export type Topic = GetSessionRecapPayload["topics"][number];

export interface ConversationChapter {
  id: string;
  seq: number;
  title: string;
  kind: "topic" | "prompt";
  timestamp?: string;
}

const valid = (seq: number) => Number.isFinite(seq) && seq >= 0;
const clean = (text: string) => text.trim().replace(/\s+/g, " ");
const rank = (topic: Topic) => ({ manual: 3, living: 2, provisional: 1 })[topic.source ?? "living"];

function preferred(topic: Topic, old: Topic) {
  return rank(topic) === rank(old) ? topic.createdAt >= old.createdAt : rank(topic) > rank(old);
}

export function buildConversationChapters({
  prompts,
  topics,
  formatUntitledTurn = (index) => `Turn ${index}`,
}: {
  prompts?: readonly Prompt[] | null;
  topics?: readonly Topic[] | null;
  formatUntitledTurn?: (index: number) => string;
}): ConversationChapter[] {
  const turns = new Map<number, Prompt>();
  for (const prompt of prompts ?? []) {
    if (!valid(prompt.seq)) continue;
    if (!turns.get(prompt.seq)?.preview.trim()) turns.set(prompt.seq, prompt);
  }
  const sequences = [...turns.keys()].sort((a, b) => a - b);
  const labels = new Map<number, Topic>();
  const first = sequences[0];
  const last = sequences.at(-1);
  for (const topic of topics ?? []) {
    if (!valid(topic.seq) || !topic.title.trim()) continue;
    // Within the prompt index each topic belongs to the preceding turn. Allow two
    // events of drift at either edge, keeping more distant topics standalone.
    let seq = topic.seq;
    if (first !== undefined && last !== undefined && seq >= first - 2 && seq <= last + 2)
      seq = sequences.findLast((turn) => turn <= topic.seq) ?? first;
    const old = labels.get(seq);
    if (!old || preferred(topic, old)) labels.set(seq, topic);
  }

  let index = 0;
  return [...new Set([...sequences, ...labels.keys()])]
    .sort((a, b) => a - b)
    .map((seq) => {
      const prompt = turns.get(seq);
      const topic = labels.get(seq);
      if (prompt) index++;
      const kind = topic && (!prompt || topic.source !== "provisional") ? "topic" : "prompt";
      const preview = clean(prompt?.preview ?? "");
      const short = preview.length <= 72 ? preview : preview.slice(0, 71).trimEnd() + "…";
      const label = clean(topic?.title ?? "");
      return {
        id: `${kind}:${seq}`,
        seq,
        kind,
        title: kind === "topic" ? label : short || label || formatUntitledTurn(index),
        timestamp: prompt?.timestamp || (kind === "topic" ? topic?.createdAt : undefined),
      };
    });
}

export function resolveActiveChapterSeq(
  chapters: readonly ConversationChapter[],
  position: number | null,
) {
  return position === null ? null : (chapters.findLast(({ seq }) => seq <= position)?.seq ?? null);
}
