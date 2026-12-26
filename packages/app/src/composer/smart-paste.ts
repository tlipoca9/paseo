import type {
  ComposerAttachment,
  InternalLinkComposerAttachment,
  InternalLinkProvider,
  SessionRefComposerAttachment,
  UserComposerAttachment,
} from "@/attachments/types";
import type { DesktopClipboardBridge, ResolvedWeWorkPaste } from "@/desktop/host";

export type PasteCard = Extract<
  UserComposerAttachment,
  { kind: "wework_message" | "internal_link" | "session_ref" }
>;
export type UpdatePasteCards = (
  update: (current: UserComposerAttachment[]) => UserComposerAttachment[],
) => void;

export function isPasteCard(item: ComposerAttachment): item is PasteCard {
  return (
    item.kind === "wework_message" || item.kind === "internal_link" || item.kind === "session_ref"
  );
}

export function pasteCardInfo(card: PasteCard) {
  const { id, title, subtitle: identifier } = card;
  const common = { id, title, identifier, url: "" };
  if (card.kind === "internal_link") {
    const { provider, providerLabel, url } = card;
    return { ...common, provider, providerLabel, url, resourceType: "link" };
  }
  return { ...common, ...cardSources[card.kind] };
}

const cardSources = {
  wework_message: { provider: "wework", providerLabel: "企业微信", resourceType: "message" },
  session_ref: { provider: "paseo", providerLabel: "Paseo 会话", resourceType: "session" },
} as const;

const hosts = new Map<string, InternalLinkProvider>([
  ["git.woa.com", "gongfeng"],
  ["tapd.woa.com", "tapd"],
  ["www.tapd.cn", "tapd"],
  ["iwiki.woa.com", "iwiki"],
]);
const providers = {
  gongfeng: ["工蜂", "gongfeng", "工蜂链接"],
  tapd: ["TAPD", "tapd_mcp_http", "TAPD 链接"],
  iwiki: ["iWiki", "iWiki", "iWiki 链接"],
} as const;

function linkLabel(
  provider: InternalLinkProvider,
  { pathname: path, searchParams: query }: URL,
): [string, string] {
  if (provider === "gongfeng") {
    const clean = path.replace(/^\/+|\/+$/g, "");
    const match = clean.match(/^(.+?)(?:\/-)?\/(merge_requests|issues)\/(\d+)(?:\/.*)?$/);
    const repo = match?.[1] ?? clean.split("/-/")[0].split("/").filter(Boolean).join("/");
    const name = repo.split("/").pop() || "工蜂链接";
    if (!match) return [name, repo.includes("/") ? repo : ""];
    return [`${name} ${match[2] === "issues" ? "#" : "!"}${match[3]}`, repo];
  }
  if (provider === "iwiki") return wikiLabel(path);
  return tapdLabel(path, query);
}

function tapdLabel(path: string, query: URLSearchParams): [string, string] {
  const project = path.match(/^\/(\d+)(?:\/|$)/)?.[1];
  const subtitle = project ? `项目 ${project}` : "";
  const story = path.match(/\/stories\/view\/(\d+)/i)?.[1] || query.get("story_id");
  const bug =
    path.match(/\/bugs\/view\/(\d+)/i)?.[1] ||
    (/\/bugtrace\/bugs\/view/i.test(path) && query.get("bug_id"));
  const task = path.match(/\/tasks\/view\/(\d+)/i)?.[1] || query.get("task_id");
  if (story) return [`TAPD 需求 #${story}`, subtitle];
  if (bug) return [`TAPD 缺陷 #${bug}`, subtitle];
  return [task ? `TAPD 任务 #${task}` : "TAPD 单据", subtitle];
}

function wikiLabel(path: string): [string, string] {
  const page = path.match(/^\/p\/([^/]+)/i)?.[1];
  const space = path.match(/^\/space\/([^/]+)/i)?.[1];
  if (!space) return [page ? `iWiki 文档 #${page}` : "iWiki 文档", ""];
  try {
    return ["iWiki 空间 " + decodeURIComponent(space), ""];
  } catch {
    return ["iWiki 空间 " + space, ""];
  }
}

function parseUrl(raw: string) {
  try {
    return new URL(raw);
  } catch {
    return null;
  }
}

export function extractInternalLinkAttachments(
  text: string,
  titlesByUrl?: ReadonlyMap<string, string>,
) {
  const links = new Map<string, InternalLinkComposerAttachment>();
  for (const raw of text.match(
    /https?:\/\/(?:git\.woa\.com|tapd\.woa\.com|www\.tapd\.cn|iwiki\.woa\.com)[^\s<>'"`，。；！？：（）【】《》]*/gi,
  ) ?? []) {
    const parsed = parseUrl(raw.replace(/[)\],.;:!?]+$/, ""));
    if (!parsed) continue;
    const provider = hosts.get(parsed.hostname);
    const url = parsed.href.replace(/\/+$/, "");
    if (!provider || links.has(url)) continue;
    const [providerLabel, tool, label] = providers[provider];
    let [title, subtitle] = linkLabel(provider, parsed);
    const anchor = titlesByUrl?.get(url)?.trim();
    if (anchor && anchor.length >= 2 && !/^https?:\/\//i.test(anchor) && anchor !== title) {
      subtitle = [title, subtitle].filter(Boolean).join(" · ");
      title = anchor.length > 64 ? anchor.slice(0, 61) + "…" : anchor;
    }
    links.set(url, {
      kind: "internal_link",
      id: `internal_link:${provider}:${url}`,
      provider,
      providerLabel,
      title,
      subtitle,
      url,
      text: `${url}\n[${label}，请优先使用 ${tool} MCP 读取详情]`,
    });
  }
  return [...links.values()];
}

export function sessionReferenceHeader(
  title: string,
  meta: { agentId?: string; workspace?: string; cwd?: string | null },
) {
  const fields = [];
  for (const [key, value] of Object.entries(meta)) {
    if (value?.trim()) fields.push(`${key}: ${value.trim()}`);
  }
  return `[Paseo 会话引用] ${title} (${fields.join(", ")})`;
}

export function parseSessionRefPaste(text: string) {
  if (!text.includes("[Paseo 会话引用]")) return null;
  const lines = text
    .trim()
    .split(/\r?\n/)
    .map((line) => line.trim());
  const header = /^\[Paseo 会话引用\]\s+(.+?)\s*\(([^)]+)\)$/;
  const start = lines.findIndex((line) => header.test(line));
  if (start < 0) return null;
  const [, title, fields] = lines[start].match(header)!;
  const meta = new Map<string, string>();
  for (const field of fields.split(",")) {
    const colon = field.indexOf(":");
    const value = field.slice(colon + 1).trim();
    if (colon > 0 && value) meta.set(field.slice(0, colon).trim(), value);
  }
  let end = start + 1;
  while (end < lines.length && /^-\s+.+?\s*\(agentId:\s*[^)]+\)$/.test(lines[end])) end++;
  const count = end - start - 1;
  const workspaceId = meta.get("workspace");
  const agentId = meta.get("agentId");
  const dir = meta.get("cwd")?.replace(/\/+$/, "").split("/").pop();
  const label = count
    ? `${count} 个会话`
    : workspaceId || (agentId && `agent ${agentId.slice(0, 8)}`);
  const subtitle = [label, dir !== title && dir].filter(Boolean).join(" · ");
  const attachment: SessionRefComposerAttachment = {
    kind: "session_ref",
    id: `session_ref:${agentId ?? workspaceId ?? title}`,
    title,
    subtitle: subtitle || "Paseo 会话引用",
    ...(workspaceId && { workspaceId }),
    ...(agentId && { agentId }),
    text: lines.slice(start, end).join("\n"),
  };
  return { attachment, isExactMatch: start === 0 && end === lines.length };
}

export function mergePasteCards(current: UserComposerAttachment[], incoming: readonly PasteCard[]) {
  const ids = new Set<string>();
  const urls = new Set<string>();
  for (const item of current) {
    if (item.kind === "internal_link") {
      ids.add(item.id);
      urls.add(item.url);
    }
  }
  const next = [...current];
  for (const card of incoming) {
    if (card.kind === "internal_link") {
      if (ids.has(card.id) || urls.has(card.url)) continue;
      ids.add(card.id);
      urls.add(card.url);
    }
    if (card.kind === "session_ref") {
      const index = next.findIndex((item) => item.kind === card.kind && item.id === card.id);
      if (index >= 0) {
        next[index] = card;
        continue;
      }
    }
    next.push(card);
  }
  return next.length === current.length && next.every((card, i) => current[i] === card)
    ? current
    : next;
}

function readWeWork(bridge: DesktopClipboardBridge | undefined, text: string) {
  try {
    return bridge?.readWeWorkData?.(text);
  } catch {
    return null;
  }
}

export function smartPaste(
  text: string,
  anchors: readonly { href: string; title: string }[],
  bridge: DesktopClipboardBridge | undefined,
  update: UpdatePasteCards,
  disposed: () => boolean,
): boolean {
  const session = parseSessionRefPaste(text);
  const cards: PasteCard[] = session ? [session.attachment] : [];
  if (session?.isExactMatch) {
    update((current) => mergePasteCards(current, cards));
    return true;
  }
  const titles = new Map<string, string>();
  for (const { href, title } of anchors) {
    const url = parseUrl(href)?.href.replace(/\/+$/, "");
    if (url && title && !titles.has(url)) titles.set(url, title);
  }
  cards.push(
    ...extractInternalLinkAttachments([text, ...anchors.map((a) => a.href)].join("\n"), titles),
  );
  const data = readWeWork(bridge, text);
  const id = `wework_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
  function message({ title, subtitle, text: body }: ResolvedWeWorkPaste): PasteCard {
    return { kind: "wework_message", id, title, subtitle, text: body };
  }
  if (data?.kind === "messages") cards.push(message(data));
  if (cards.length) update((current) => mergePasteCards(current, cards));
  const full = data?.kind === "messages";
  const resolve = bridge?.resolveWeWorkPaste;
  if (data && resolve) {
    const enrich = async () => {
      const result = await resolve(data);
      if (!result || disposed()) return;
      const card = message(result);
      update((current) => {
        if (!full) return [...current, card];
        const index = current.findIndex((item) => item.kind === "wework_message" && item.id === id);
        if (index < 0) return current;
        const next = [...current];
        next[index] = card;
        return next;
      });
    };
    void enrich().catch(() => {});
  }
  return full;
}
