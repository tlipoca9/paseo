import { afterEach, describe, expect, it, vi } from "vitest";
import type { WeWorkMessageComposerAttachment, UserComposerAttachment } from "@/attachments/types";
import type { DesktopHostBridge, ResolvedWeWorkPaste, WeWorkClipboardData } from "@/desktop/host";
import { openComposerAttachment } from "@/composer/actions";
import { splitComposerAttachmentsForSubmit } from "@/composer/attachments/submit";
import { pasteLinkedClipboardText } from "@/composer/pasted-text.web";
import { submitAgentInput } from "@/composer/submit";
import { isUserComposerAttachment } from "@/stores/draft-store/state";

function setDesktopBridge(bridge: DesktopHostBridge | undefined): void {
  Object.defineProperty(globalThis, "window", {
    value: bridge ? { paseoDesktop: bridge } : {},
    configurable: true,
    writable: true,
  });
}

function editor() {
  let cards: UserComposerAttachment[] = [];
  return {
    get cards() {
      return cards;
    },
    removeAll() {
      cards = [];
    },
    paste(plain: string, disposed = () => false) {
      const clipboard = { getData: (type: string) => (type === "text/plain" ? plain : "") };
      return pasteLinkedClipboardText(
        documentStub,
        clipboard,
        (update) => {
          cards = update(cards);
        },
        disposed,
      );
    },
  };
}
const documentStub = {} as HTMLElement;

describe("WeWork Smart Paste attachment card", () => {
  afterEach(() => {
    setDesktopBridge(undefined);
    vi.restoreAllMocks();
  });

  it("immediately adds a wework_message card for full messages and upgrades it via background wxwork enrichment", async () => {
    let resolvePending: ((value: ResolvedWeWorkPaste | null) => void) | null = null;
    const clipboardData: WeWorkClipboardData = {
      kind: "messages",
      title: "今晚 8 点发布 v0.18",
      subtitle: "R:1970325000123456 · 2024-11-25 16:00",
      text: "> 今晚 8 点发布 v0.18\n\n- conversation_id: R:1970325000123456",
      plainText: "今晚 8 点发布 v0.18",
      messages: [{ conversationId: "R:1970325000123456", sendTime: 1732550400 }],
    };

    setDesktopBridge({
      clipboard: {
        readWeWorkData: () => clipboardData,
        resolveWeWorkPaste: () =>
          new Promise<ResolvedWeWorkPaste | null>((resolve) => {
            resolvePending = resolve;
          }),
      },
    });

    const input = editor();
    const handled = input.paste("今晚 8 点发布 v0.18");
    const added = input.cards.find((card) => card.kind === "wework_message");
    expect(added?.id).toMatch(/^wework_/);
    expect(handled).toBe(true);
    expect(input.cards).toHaveLength(1);
    expect(input.cards[0]).toMatchObject({
      kind: "wework_message",
      title: "今晚 8 点发布 v0.18",
      subtitle: "R:1970325000123456 · 2024-11-25 16:00",
    });
    expect(input.cards[0]).not.toHaveProperty("messages");

    resolvePending!({
      title: "今晚 8 点发布 v0.18",
      subtitle: "发布群 · 张三 · 2024-11-25 16:00",
      text: "> 今晚 8 点发布 v0.18\n\n- conversation: 发布群, ref: wxwork-message:1",
    });
    await Promise.resolve();
    await Promise.resolve();

    expect(input.cards).toEqual([
      {
        id: added?.id,
        kind: "wework_message",
        title: "今晚 8 点发布 v0.18",
        subtitle: "发布群 · 张三 · 2024-11-25 16:00",
        text: "> 今晚 8 点发布 v0.18\n\n- conversation: 发布群, ref: wxwork-message:1",
      },
    ]);
  });

  it("lets partial WeWork selection paste cleanly and attaches a card only if background wxwork resolves", async () => {
    setDesktopBridge({
      clipboard: {
        readWeWorkData: () => ({ kind: "partial", plainText: "部分选中的报错日志" }),
        resolveWeWorkPaste: async () => ({
          title: "刚才出现部分选中的报错日志",
          subtitle: "告警群 · 李四 · 2026-11-26 10:30",
          text: "> 刚才出现部分选中的报错日志\n\n- conversation_id: R:888",
        }),
      },
    });

    const input = editor();
    const handled = input.paste("部分选中的报错日志");
    // Returns false so normal plain-text paste runs without inline bracketed text.
    expect(handled).toBe(false);
    expect(input.cards).toHaveLength(0);

    await Promise.resolve();
    await Promise.resolve();

    expect(input.cards).toHaveLength(1);
    expect(input.cards[0]).toMatchObject({
      kind: "wework_message",
      title: "刚才出现部分选中的报错日志",
      subtitle: "告警群 · 李四 · 2026-11-26 10:30",
    });
  });

  it.each(["null", "rejection"])("keeps plain text on partial resolution %s", async (failure) => {
    setDesktopBridge({
      clipboard: {
        readWeWorkData: () => ({ kind: "partial", plainText: "普通片段" }),
        resolveWeWorkPaste: async () => {
          if (failure === "rejection") throw Error("offline");
          return null;
        },
      },
    });

    const input = editor();
    expect(input.paste("普通片段")).toBe(false);
    await Promise.resolve();
    await Promise.resolve();
    expect(input.cards).toHaveLength(0);
  });

  it("never restores removed cards or attaches a resolved selection after disposal", async () => {
    const input = editor();
    const card = { title: "预览", subtitle: "群", text: "正文" };
    setDesktopBridge({
      clipboard: {
        readWeWorkData: () => ({
          ...card,
          kind: "messages",
          plainText: "正文",
          messages: [{ conversationId: "R:7" }],
        }),
        resolveWeWorkPaste: async () => card,
      },
    });
    expect(input.paste("正文")).toBe(true);
    input.removeAll();
    const empty = input.cards;
    await Promise.resolve();
    expect(input.cards).toBe(empty);
    setDesktopBridge({
      clipboard: {
        readWeWorkData: () => ({ kind: "partial", plainText: "正文" }),
        resolveWeWorkPaste: async () => card,
      },
    });
    expect(input.paste("正文", () => true)).toBe(false);
    await Promise.resolve();
    expect(input.cards).toEqual([]);
  });

  it("drops late partial WeWork enrichment once the draft has been submitted", async () => {
    let resolvePending: ((value: ResolvedWeWorkPaste | null) => void) | null = null;
    setDesktopBridge({
      clipboard: {
        readWeWorkData: () => ({ kind: "partial", plainText: "部分报错日志" }),
        resolveWeWorkPaste: () =>
          new Promise<ResolvedWeWorkPaste | null>((resolve) => {
            resolvePending = resolve;
          }),
      },
    });

    let epoch = 0;
    let draftText = "部分报错日志";
    let cards: UserComposerAttachment[] = [];
    const pasteEpoch = epoch;
    const clipboard = { getData: (type: string) => (type === "text/plain" ? draftText : "") };
    expect(
      pasteLinkedClipboardText(
        documentStub,
        clipboard,
        (update) => {
          cards = update(cards);
        },
        () => epoch !== pasteEpoch,
      ),
    ).toBe(false);

    // Submit clears the draft before wxwork enrichment returns.
    const result = await submitAgentInput({
      message: draftText,
      attachments: cards,
      isAgentRunning: false,
      canSubmit: true,
      queueMessage: async () => {},
      submitMessage: async () => {},
      clearDraft: () => {
        epoch += 1;
      },
      setUserInput: (next) => {
        if (next === "") epoch += 1;
        draftText = next;
      },
      setAttachments: (next) => {
        cards = next;
      },
      getDraftRevision: () => epoch,
      setSendError: () => {},
      setIsProcessing: () => {},
    });
    expect(result).toBe("submitted");
    expect(cards).toEqual([]);

    resolvePending!({
      title: "迟到的企微卡片",
      subtitle: "告警群 · 张三",
      text: "> 迟到的企微卡片",
    });
    await Promise.resolve();
    await Promise.resolve();
    expect(cards).toEqual([]);
  });

  it("prioritizes an exact session and replaces the same reference in mixed text", () => {
    const input = editor();
    const readWeWorkData = vi.fn(() => null);
    setDesktopBridge({ clipboard: { readWeWorkData } });
    expect(input.paste("[Paseo 会话引用] 旧标题 (agentId: abc)")).toBe(true);
    expect(readWeWorkData).not.toHaveBeenCalled();
    const ref = "[Paseo 会话引用] 新标题 (agentId: abc)";
    expect(input.paste(`看下\n${ref}\nhttps://iwiki.woa.com/p/1`)).toBe(false);
    expect(input.cards).toMatchObject([
      { kind: "session_ref", title: "新标题", text: ref },
      { kind: "internal_link", title: "iWiki 文档 #1" },
    ]);
    expect(splitComposerAttachmentsForSubmit(input.cards).attachments[0]).toMatchObject({
      type: "text",
      title: "新标题",
      text: ref,
      externalResource: {
        provider: "paseo",
        providerLabel: "Paseo 会话",
        resourceType: "session",
        id: "session_ref:abc",
        identifier: "agent abc",
        url: "",
      },
    });
  });

  it("validates draft persistence, opens preview callback, and submits as a text AgentAttachment with externalResource", () => {
    const attachment: WeWorkMessageComposerAttachment = {
      kind: "wework_message",
      id: "wework_test_1",
      title: "今晚 8 点发布 v0.18",
      subtitle: "发布群 · 张三 · 2024-11-25 16:00",
      text: "> 今晚 8 点发布 v0.18\n\n- conversation_id: R:1970325000123456",
    };

    expect(isUserComposerAttachment(attachment)).toBe(true);

    const openPasteCard = vi.fn();
    openComposerAttachment({
      attachment,
      setLightboxMetadata: vi.fn(),
      openWorkspaceAttachment: vi.fn(() => false),
      openExternalUrl: vi.fn(),
      openPasteCard,
    });
    expect(openPasteCard).toHaveBeenCalledWith(attachment);

    const submitted = splitComposerAttachmentsForSubmit([attachment]);
    expect(submitted.images).toEqual([]);
    expect(submitted.attachments).toEqual([
      {
        type: "text",
        mimeType: "text/plain",
        title: "今晚 8 点发布 v0.18",
        text: "> 今晚 8 点发布 v0.18\n\n- conversation_id: R:1970325000123456",
        externalResource: {
          provider: "wework",
          providerLabel: "企业微信",
          resourceType: "message",
          id: "wework_test_1",
          identifier: "发布群 · 张三 · 2024-11-25 16:00",
          title: "今晚 8 点发布 v0.18",
          url: "",
        },
      },
    ]);
  });

  it("extracts internal dev link cards from clipboard text without mutating pasted text and submits via externalResource", () => {
    const input = editor();
    expect(
      input.paste(
        "麻烦看下 MR https://git.woa.com/org/sandstorm/-/merge_requests/88 和文档 https://iwiki.woa.com/p/40123456。",
      ),
    ).toBe(false);
    const links = input.cards;
    expect(links).toHaveLength(2);
    expect(links[0]).toMatchObject({
      kind: "internal_link",
      provider: "gongfeng",
      providerLabel: "工蜂",
      title: "sandstorm !88",
      subtitle: "org/sandstorm",
      url: "https://git.woa.com/org/sandstorm/-/merge_requests/88",
    });
    expect(links[1]).toMatchObject({
      kind: "internal_link",
      provider: "iwiki",
      providerLabel: "iWiki",
      title: "iWiki 文档 #40123456",
      subtitle: "",
      url: "https://iwiki.woa.com/p/40123456",
    });

    for (const link of links) {
      expect(isUserComposerAttachment(link)).toBe(true);
    }

    const submitted = splitComposerAttachmentsForSubmit(links);
    expect(submitted.images).toEqual([]);
    expect(submitted.attachments).toEqual([
      {
        type: "text",
        mimeType: "text/plain",
        title: "sandstorm !88",
        text: "https://git.woa.com/org/sandstorm/-/merge_requests/88\n[工蜂链接，请优先使用 gongfeng MCP 读取详情]",
        externalResource: {
          provider: "gongfeng",
          providerLabel: "工蜂",
          resourceType: "link",
          id: "internal_link:gongfeng:https://git.woa.com/org/sandstorm/-/merge_requests/88",
          identifier: "org/sandstorm",
          title: "sandstorm !88",
          url: "https://git.woa.com/org/sandstorm/-/merge_requests/88",
        },
      },
      {
        type: "text",
        mimeType: "text/plain",
        title: "iWiki 文档 #40123456",
        text: "https://iwiki.woa.com/p/40123456\n[iWiki 链接，请优先使用 iWiki MCP 读取详情]",
        externalResource: {
          provider: "iwiki",
          providerLabel: "iWiki",
          resourceType: "link",
          id: "internal_link:iwiki:https://iwiki.woa.com/p/40123456",
          identifier: "",
          title: "iWiki 文档 #40123456",
          url: "https://iwiki.woa.com/p/40123456",
        },
      },
    ]);
  });
});
