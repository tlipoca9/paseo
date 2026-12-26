import { execFileSync } from "node:child_process";
import { beforeEach, afterEach, describe, expect, it, vi } from "vitest";
import {
  readWeWorkClipboardDataAsync,
  readWeWorkClipboardPasteAsync,
  resolveWeWorkPaste,
  type DesktopWeWorkClipboardReader,
  type WxWorkCliRunner,
} from "./wework-clipboard.js";

const WEWORK_PASTEBOARD_REPORT_KEY = "WWKPrivatePBDataReportKey";
const WEWORK_PASTEBOARD_RICH_KEY = "WWKPrivatePBDataKey_Rich";

function encodeVarint(value: bigint | number): Uint8Array {
  let n = BigInt(value);
  const bytes: number[] = [];
  do {
    let byte = Number(n & 0x7fn);
    n >>= 7n;
    if (n > 0n) byte |= 0x80;
    bytes.push(byte);
  } while (n > 0n);
  return Uint8Array.from(bytes);
}

function encodeVarintField(fieldNumber: number, value: bigint | number): Uint8Array {
  const tag = encodeVarint((BigInt(fieldNumber) << 3n) | 0n);
  const val = encodeVarint(value);
  return Buffer.concat([tag, val]);
}

function encodeBytesField(fieldNumber: number, payload: Uint8Array | string): Uint8Array {
  const bytes = typeof payload === "string" ? Buffer.from(payload, "utf8") : payload;
  const tag = encodeVarint((BigInt(fieldNumber) << 3n) | 2n);
  const len = encodeVarint(bytes.length);
  return Buffer.concat([tag, len, bytes]);
}

function buildBinaryPlistDataArray(items: readonly Uint8Array[]): Buffer {
  const entries = items.map((item) => `<data>${Buffer.from(item).toString("base64")}</data>`);
  return execFileSync("/usr/bin/plutil", ["-convert", "binary1", "-o", "-", "--", "-"], {
    maxBuffer: 4 * 1024 * 1024,
    input: `<plist version="1.0"><array>${entries.join("")}</array></plist>`,
  });
}

function makeClipboardReader(
  buffers: Record<string, Buffer>,
  plainText = "",
): DesktopWeWorkClipboardReader {
  return {
    readBuffer(format: string) {
      return buffers[format] ?? Buffer.alloc(0);
    },
    readText() {
      return plainText;
    },
  };
}

it("leaves non-macOS clipboards untouched even when the rich format is present", async () => {
  const reader = makeClipboardReader({ [WEWORK_PASTEBOARD_RICH_KEY]: Buffer.from("rich") });
  const read = vi.spyOn(reader, "readBuffer");
  expect(await readWeWorkClipboardPasteAsync(reader, "win32", "text")).toBeNull();
  expect(await readWeWorkClipboardDataAsync(reader, "linux", "text")).toBeNull();
  expect(read).not.toHaveBeenCalled();
});

it("ignores ordinary clipboard text and corrupt headers", async () => {
  const corrupt = makeClipboardReader({
    [WEWORK_PASTEBOARD_REPORT_KEY]: Buffer.from("corrupt-bytes"),
  });
  expect(await readWeWorkClipboardPasteAsync(corrupt, "darwin", "normal text")).toBeNull();
  expect(
    await readWeWorkClipboardPasteAsync(makeClipboardReader({}), "darwin", "normal text"),
  ).toBeNull();
});

it("reads a rich-only selection via the Electron clipboard", async () => {
  const richMime = `electron application/osclipboard;format="${WEWORK_PASTEBOARD_RICH_KEY}"`;
  const asyncPartial = await readWeWorkClipboardDataAsync(
    {
      has: async (mime: string) => mime === richMime,
      read: async () => [],
      readText: async () => "异步选中文本",
    },
    "darwin",
  );
  expect(asyncPartial).toEqual({
    kind: "partial",
    plainText: "异步选中文本",
  });
});

describe.runIf(process.platform === "darwin")("wework-clipboard", () => {
  it("decodes a single group message from bplist00 + protobuf and formats a structured reference", async () => {
    const pb = Buffer.concat([
      encodeVarintField(2, 900012345n),
      encodeVarintField(3, 1), // group chat -> R:
      encodeVarintField(4, 1970325000123456n),
      encodeVarintField(5, 42),
      encodeVarintField(6, 1688850001234567n),
      encodeVarintField(7, 2),
      encodeVarintField(8, 1732550400),
      encodeBytesField(10, encodeBytesField(1, "今晚 8 点发布 v0.18")),
    ]);
    const bplist = buildBinaryPlistDataArray([pb]);

    const data = await readWeWorkClipboardDataAsync(
      makeClipboardReader({ [WEWORK_PASTEBOARD_REPORT_KEY]: bplist }),
      "darwin",
    );
    expect(data).toMatchObject({
      kind: "messages",
      title: "今晚 8 点发布 v0.18",
      text: "> 今晚 8 点发布 v0.18\n\n- conversation_id: R:1970325000123456, server_id: 900012345, sequence: 42, sender_id: 1688850001234567, send_time: 1732550400 (2024-11-25 16:00:00Z)\n\n如需上下文，可用 `wxwork` 按 `conversation_id` 和 `send_time` 查询。",
      messages: [
        {
          serverId: "900012345",
          conversationType: 1,
          conversationId: "R:1970325000123456",
          sequence: "42",
          senderId: "1688850001234567",
          contentType: 2,
          sendTime: 1732550400,
          previewText: "今晚 8 点发布 v0.18",
        },
      ],
    });

    const formatted = await readWeWorkClipboardPasteAsync(
      makeClipboardReader({ [WEWORK_PASTEBOARD_REPORT_KEY]: bplist }),
      "darwin",
      "今晚 8 点发布 v0.18",
    );
    expect(formatted).toContain("> 今晚 8 点发布 v0.18");
    expect(formatted).toContain(
      "- conversation_id: R:1970325000123456, server_id: 900012345, sequence: 42, sender_id: 1688850001234567, send_time: 1732550400 (2024-11-25 16:00:00Z)",
    );
    expect(formatted).toContain(
      "[企业微信消息，如需上下文可用 wxwork 按 conversation_id/send_time 查询，未命中先同步]",
    );
  });

  it("decodes multiple messages (including DM S: prefix) in one pasteboard array", async () => {
    const msg1 = Buffer.concat([
      encodeVarintField(2, 1001),
      encodeVarintField(3, 0), // DM -> S:
      encodeVarintField(4, 16888500999n),
      encodeVarintField(5, 10),
      encodeVarintField(6, 16888500111n),
      encodeVarintField(8, 1732550400),
      encodeBytesField(10, encodeBytesField(1, "第一条消息")),
    ]);
    const msg2 = Buffer.concat([
      encodeVarintField(2, 1002),
      encodeVarintField(3, 0),
      encodeVarintField(4, 16888500999n),
      encodeVarintField(5, 11),
      encodeVarintField(6, 16888500222n),
      encodeVarintField(8, 1732550460),
      encodeBytesField(10, encodeBytesField(1, "第二条消息")),
    ]);
    const bplist = buildBinaryPlistDataArray([msg1, msg2]);

    const formatted = await readWeWorkClipboardPasteAsync(
      makeClipboardReader({ [WEWORK_PASTEBOARD_REPORT_KEY]: bplist }),
      "darwin",
      "",
    );
    expect(formatted).toContain("- 第一条消息 (conversation_id: S:16888500999, server_id: 1001");
    expect(formatted).toContain("- 第二条消息 (conversation_id: S:16888500999, server_id: 1002");
  });

  it("extracts readable UTF-8 preview from rich card payload when plain text is empty, and falls back to [富文本/卡片消息] for opaque payloads", async () => {
    const cardWithText = Buffer.concat([
      encodeVarintField(2, 555),
      encodeVarintField(3, 1),
      encodeVarintField(4, 88888),
      encodeVarintField(8, 1732550400),
      encodeBytesField(
        10,
        Buffer.concat([
          encodeBytesField(1, "审批通知：生产发布申请"),
          encodeBytesField(2, "点击查看详情"),
        ]),
      ),
    ]);
    const formattedCard = await readWeWorkClipboardPasteAsync(
      makeClipboardReader({
        [WEWORK_PASTEBOARD_REPORT_KEY]: buildBinaryPlistDataArray([cardWithText]),
      }),
      "darwin",
      "",
    );
    expect(formattedCard).toContain("> 审批通知：生产发布申请 · 点击查看详情");
    expect(formattedCard).toContain("conversation_id: R:88888");

    const opaqueCard = Buffer.concat([
      encodeVarintField(2, 556),
      encodeVarintField(3, 1),
      encodeVarintField(4, 88888),
      encodeVarintField(8, 1732550401),
      encodeBytesField(10, Uint8Array.from([0xff, 0xfe, 0x00, 0x01])),
    ]);
    const formattedOpaque = await readWeWorkClipboardPasteAsync(
      makeClipboardReader({
        [WEWORK_PASTEBOARD_REPORT_KEY]: buildBinaryPlistDataArray([opaqueCard]),
      }),
      "darwin",
      "",
    );
    expect(formattedOpaque).toContain("> [富文本/卡片消息]");
    expect(formattedOpaque).toContain("conversation_id: R:88888");
  });

  it("handles drag-selected partial text (empty bplist array + WWKPrivatePBDataKey_Rich) with lightweight source hint", async () => {
    const emptyBplist = buildBinaryPlistDataArray([]);
    const formatted = await readWeWorkClipboardPasteAsync(
      makeClipboardReader({
        [WEWORK_PASTEBOARD_REPORT_KEY]: emptyBplist,
        [WEWORK_PASTEBOARD_RICH_KEY]: Buffer.from("rich-fingerprint"),
      }),
      "darwin",
      "部分选中的报错日志片段",
    );

    expect(formatted).toBe(
      "部分选中的报错日志片段\n\n[来自企业微信，如需上下文可用 wxwork 按原句反查，未命中先同步]",
    );
  });

  it("ignores corrupt protobuf entries", async () => {
    expect(
      await readWeWorkClipboardDataAsync(
        makeClipboardReader({
          [WEWORK_PASTEBOARD_REPORT_KEY]: buildBinaryPlistDataArray([
            Buffer.from([0xff, 0xff, 0xff]),
          ]),
        }),
        "darwin",
        "ordinary",
      ),
    ).toBeNull();
  });

  it("decodes rich reports whose base64 representation exceeds 2 MiB", async () => {
    const message = Buffer.concat([
      encodeVarintField(2, 8),
      encodeVarintField(4, 11),
      encodeBytesField(10, Buffer.alloc(1600 * 1024, 0xff)),
    ]);
    const reader = makeClipboardReader({
      [WEWORK_PASTEBOARD_REPORT_KEY]: buildBinaryPlistDataArray([message]),
    });
    expect(await readWeWorkClipboardDataAsync(reader, "darwin", "大卡片")).toMatchObject({
      kind: "messages",
      title: "大卡片",
      subtitle: "11",
    });
  });

  it("reads WeWork pasteboard entries via Electron 44 async W3C clipboard API", async () => {
    const pb = Buffer.concat([
      encodeVarintField(2, 777),
      encodeVarintField(3, 1),
      encodeVarintField(4, 123456),
      encodeVarintField(8, 1732550400),
      encodeBytesField(10, encodeBytesField(1, "异步剪贴板测试")),
    ]);
    const bplist = buildBinaryPlistDataArray([pb]);
    const reportMime = `electron application/osclipboard;format="${WEWORK_PASTEBOARD_REPORT_KEY}"`;

    const broken = new Blob(["unavailable"]);
    vi.spyOn(broken, "arrayBuffer").mockRejectedValue(new Error("clipboard changed"));
    const asyncClipboard = {
      has: async (mime: string) => mime === reportMime,
      read: async () => [
        { types: [reportMime], getType: async () => broken },
        {
          types: [reportMime],
          getType: async () => new Blob([new Uint8Array(bplist)]),
        },
      ],
      readText: async () => "",
    };

    const result = await readWeWorkClipboardPasteAsync(asyncClipboard, "darwin");
    expect(broken.arrayBuffer).toHaveBeenCalledOnce();
    expect(result).toContain("> 异步剪贴板测试");
    expect(result).toContain("conversation_id: R:123456");
  });

  it("reads structured WeWork clipboard data for single/multiple messages and partial selections", async () => {
    const pb1 = Buffer.concat([
      encodeVarintField(2, 900012345n),
      encodeVarintField(3, 1),
      encodeVarintField(4, 1970325000123456n),
      encodeVarintField(5, 42),
      encodeVarintField(6, 1688850001234567n),
      encodeVarintField(8, 1732550400),
      encodeBytesField(10, encodeBytesField(1, "今晚 8 点发布 v0.18")),
    ]);
    const singleData = await readWeWorkClipboardDataAsync(
      makeClipboardReader({ [WEWORK_PASTEBOARD_REPORT_KEY]: buildBinaryPlistDataArray([pb1]) }),
      "darwin",
      "今晚 8 点发布 v0.18",
    );
    expect(singleData).toMatchObject({
      kind: "messages",
      title: "今晚 8 点发布 v0.18",
      subtitle: "R:1970325000123456 · 2024-11-25 16:00",
      plainText: "今晚 8 点发布 v0.18",
    });
    if (singleData?.kind === "messages") {
      expect(singleData.text).toContain("conversation_id: R:1970325000123456");
      expect(singleData.text).toContain("server_id: 900012345");
      expect(singleData.text).not.toContain("[来自企业微信");
      expect(singleData.messages).toHaveLength(1);
      expect("payload" in singleData.messages[0]!).toBe(false);
    }

    const pb2 = Buffer.concat([
      encodeVarintField(2, 900012346n),
      encodeVarintField(3, 1),
      encodeVarintField(4, 1970325000123456n),
      encodeVarintField(8, 1732550460),
      encodeBytesField(10, encodeBytesField(1, "收到")),
    ]);
    const multiData = await readWeWorkClipboardDataAsync(
      makeClipboardReader({
        [WEWORK_PASTEBOARD_REPORT_KEY]: buildBinaryPlistDataArray([pb1, pb2]),
      }),
      "darwin",
      "",
    );
    expect(multiData).toMatchObject({
      kind: "messages",
      title: "2 条企业微信消息",
    });

    const partialData = await readWeWorkClipboardDataAsync(
      makeClipboardReader({
        [WEWORK_PASTEBOARD_REPORT_KEY]: buildBinaryPlistDataArray([]),
        [WEWORK_PASTEBOARD_RICH_KEY]: Buffer.from("rich"),
      }),
      "darwin",
      "部分选中的报错日志片段",
    );
    expect(partialData).toEqual({
      kind: "partial",
      plainText: "部分选中的报错日志片段",
    });
  });

  it("distinguishes empty reports from malformed plists without a rich marker", async () => {
    const clipboard = makeClipboardReader(
      { [WEWORK_PASTEBOARD_REPORT_KEY]: buildBinaryPlistDataArray([]) },
      "原文",
    );
    expect(await readWeWorkClipboardDataAsync(clipboard, "darwin")).toEqual({
      kind: "partial",
      plainText: "原文",
    });
    expect(await readWeWorkClipboardDataAsync(clipboard, "darwin", "   ")).toBeNull();
  });

  it("rejects overflowing varints without dropping valid neighboring messages", async () => {
    const bad = Buffer.concat([encodeVarintField(2, 1n << 64n), encodeVarintField(4, 5)]);
    const good = Buffer.concat([
      encodeVarintField(2, 8),
      encodeVarintField(4, 9),
      encodeBytesField(10, "直接文本"),
    ]);
    const clipboard = makeClipboardReader({
      [WEWORK_PASTEBOARD_REPORT_KEY]: buildBinaryPlistDataArray([bad, good]),
    });
    expect(await readWeWorkClipboardDataAsync(clipboard, "darwin")).toMatchObject({
      kind: "messages",
      title: "直接文本",
      messages: [{ serverId: "8", conversationId: "9" }],
    });
  });

  it("preserves 64-bit IDs, repeated nested fields and empty quoted lines", async () => {
    const pb = Buffer.concat([
      encodeVarintField(2, 18446744073709551615n),
      encodeVarintField(4, 0),
      encodeBytesField(
        10,
        Buffer.concat([
          encodeBytesField(1, "标题"),
          encodeBytesField(1, "标题"),
          encodeBytesField(2, encodeBytesField(3, "详情")),
        ]),
      ),
    ]);
    const clipboard = makeClipboardReader({
      [WEWORK_PASTEBOARD_REPORT_KEY]: buildBinaryPlistDataArray([pb]),
    });
    expect(
      await readWeWorkClipboardDataAsync(clipboard, "darwin", "第一行\r\n\r\n第二行"),
    ).toMatchObject({
      title: "第一行",
      text: expect.stringContaining(
        "> 第一行\n>\n> 第二行\n\n- conversation_id: 0, server_id: 18446744073709551615",
      ),
      messages: [{ previewText: "标题 · 详情" }],
    });
  });

  it("enforces fail-closed size, entry count, and protobuf field bounds", async () => {
    const arrayBuffer = vi.fn(async () => new ArrayBuffer(0));
    const hugeBlob = new Blob(["x"]);
    Object.defineProperty(hugeBlob, "size", { value: 9 << 20 });
    Object.defineProperty(hugeBlob, "arrayBuffer", { value: arrayBuffer });
    const reportType = `electron application/osclipboard;format="${WEWORK_PASTEBOARD_REPORT_KEY}"`;
    const asyncClipboard = {
      has: async (mime: string) => mime === reportType,
      read: async () => [{ types: [reportType], getType: async () => hugeBlob }],
      readText: async () => "",
    };
    expect(await readWeWorkClipboardDataAsync(asyncClipboard, "darwin", "原文")).toBeNull();
    expect(arrayBuffer).not.toHaveBeenCalled();

    const tiny = Buffer.concat([encodeVarintField(2, 1), encodeVarintField(4, 2)]);
    const tooManyEntries = buildBinaryPlistDataArray(Array.from({ length: 205 }, () => tiny));
    expect(
      await readWeWorkClipboardDataAsync(
        makeClipboardReader({ [WEWORK_PASTEBOARD_REPORT_KEY]: tooManyEntries }),
        "darwin",
        "原文",
      ),
    ).toBeNull();

    const tooManyFields = Buffer.concat(
      Array.from({ length: 520 }, (_, i) => encodeVarintField((i % 8) + 1, 1)),
    );
    expect(
      await readWeWorkClipboardDataAsync(
        makeClipboardReader({
          [WEWORK_PASTEBOARD_REPORT_KEY]: buildBinaryPlistDataArray([tooManyFields]),
        }),
        "darwin",
        "原文",
      ),
    ).toBeNull();
  });
});

describe("wxwork lookup", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("preserves non-numeric CLI timestamps without discarding a matching card", async () => {
    const runner: WxWorkCliRunner = async () =>
      JSON.stringify({
        ok: true,
        data: { messages: [{ text: "计划上线", send_time: "Infinity" }] },
      });
    expect(await resolveWeWorkPaste({ kind: "partial", plainText: "上线" }, runner)).toMatchObject({
      title: "计划上线",
      subtitle: "Infinity",
      text: expect.stringContaining("send_time: Infinity"),
    });
  });

  it("keeps the latest matching selection, including CLI aliases and numeric timestamps", async () => {
    const runner: WxWorkCliRunner = async () =>
      JSON.stringify({
        ok: true,
        data: {
          items: [
            { text: "上线计划 1", created_at: "2024-11-24T16:00:00Z" },
            {
              content: "上线计划 2",
              timestamp: 1732550400,
              chat_name: "群",
              chat_id: 222,
              sender_id: 55,
            },
            { text: "其他内容", send_time: 1732559999 },
          ],
        },
      });
    expect(await resolveWeWorkPaste({ kind: "partial", plainText: "上线计划" }, runner)).toEqual({
      title: "上线计划 2",
      subtitle: "群 · 55 · 2024-11-25 16:00",
      text: "> 上线计划 2\n\n- conversation: 群, conversation_id: 222, sender_id: 55, send_time: 1732550400 (2024-11-25 16:00:00Z)\n\n如需上下文，可用 `wxwork` 按 `conversation_id` / `ref` 查询。",
    });
  });

  it("retains the session fallback for malformed query JSON and respects an expired deadline", async () => {
    const runner = vi
      .fn<WxWorkCliRunner>()
      .mockResolvedValueOnce("invalid")
      .mockResolvedValueOnce(
        JSON.stringify({ ok: true, data: { items: [{ id: "S:42", title: "单聊" }] } }),
      );
    const input = {
      kind: "messages" as const,
      title: "标题",
      subtitle: "S:42",
      text: "> 引用",
      plainText: "",
      messages: [{ conversationId: "S:42" }],
    };
    expect(await resolveWeWorkPaste(input, runner, 0)).toBeNull();
    expect(runner).not.toHaveBeenCalled();
    expect(await resolveWeWorkPaste(input, runner)).toEqual({
      title: "标题",
      subtitle: "单聊",
      text: "会话: 单聊\n\n> 引用",
    });
  });

  it("queries clean snippets and ignores short input", async () => {
    const runner = vi.fn<WxWorkCliRunner>().mockResolvedValue(null);
    const url = "https://git.woa.com/team/repo/merge_requests/123";
    for (const plainText of ["  hello   world \n second line ", url, "a", "   "]) {
      await resolveWeWorkPaste({ kind: "partial", plainText }, runner);
    }
    expect(runner.mock.calls.map(([args]) => args[4])).toEqual(["hello world", url]);
  });

  it("resolves partial WeWork paste via best-effort wxwork query and returns null on failure", async () => {
    const mockRunner: WxWorkCliRunner = async (args) => {
      expect(args).toEqual(["--format", "json", "messages", "query", "报错日志片段", "-n", "5"]);
      return JSON.stringify({
        ok: true,
        data: {
          messages: [
            {
              text: "刚才线上出现报错日志片段，请排查",
              ref: "wxwork-message:abc123",
              conversation_id: "R:10001",
              conversation_name: "发布值班群",
              sender: "张三",
              sender_id: "168885001",
              send_time: "2026-11-26T10:30:00+08:00",
            },
          ],
        },
      });
    };

    const resolved = await resolveWeWorkPaste(
      { kind: "partial", plainText: "报错日志片段" },
      mockRunner,
    );
    expect(resolved).toMatchObject({
      title: "刚才线上出现报错日志片段，请排查",
      subtitle: "发布值班群 · 张三 · 2026-11-26 10:30",
    });
    expect(resolved?.text).toContain("conversation_id: R:10001");
    expect(resolved?.text).toContain("ref: wxwork-message:abc123");

    // Offline / ES error / throwing runner must return null silently.
    const offlineRunner: WxWorkCliRunner = async () =>
      JSON.stringify({ ok: false, error: { code: "index_unavailable" } });
    expect(
      await resolveWeWorkPaste({ kind: "partial", plainText: "报错日志片段" }, offlineRunner),
    ).toBeNull();

    const throwingRunner: WxWorkCliRunner = async () => {
      throw new Error("ENOENT");
    };
    expect(
      await resolveWeWorkPaste({ kind: "partial", plainText: "报错日志片段" }, throwingRunner),
    ).toBeNull();
  });

  it("enriches structured WeWork messages via wxwork query and falls back to sessions", async () => {
    const queryRunner: WxWorkCliRunner = async (args) => {
      if (args[2] === "messages") {
        return JSON.stringify({
          ok: true,
          data: {
            messages: [
              {
                text: "今晚 8 点发布 v0.18",
                ref: "wxwork-message:m42",
                conversation_id: "R:1970325000123456",
                conversation_name: "AgentRuntime 研发群",
                sender: "李四",
                sender_id: "1688850001234567",
                server_id: "900012345",
                sequence: "42",
                send_time: "2024-11-25T24:00:00+08:00",
              },
            ],
          },
        });
      }
      return null;
    };

    const enriched = await resolveWeWorkPaste(
      {
        kind: "messages",
        title: "今晚 8 点发布 v0.18",
        subtitle: "R:1970325000123456 · 2024-11-25 16:00",
        text: "> 今晚 8 点发布 v0.18",
        plainText: "今晚 8 点发布 v0.18",
        messages: [
          {
            conversationId: "R:1970325000123456",
            serverId: "900012345",
            sequence: "42",
            senderId: "1688850001234567",
            sendTime: 1732550400,
          },
        ],
      },
      queryRunner,
    );
    expect(enriched?.subtitle).toContain("AgentRuntime 研发群");
    expect(enriched?.subtitle).toContain("李四");
    expect(enriched?.text).toContain("ref: wxwork-message:m42");

    // Fallback to sessions when messages query returns empty.
    const sessionsFallbackRunner: WxWorkCliRunner = async (args) => {
      if (args[2] === "messages") {
        return JSON.stringify({ ok: true, data: { messages: [] } });
      }
      if (args[2] === "sessions") {
        return JSON.stringify({
          ok: true,
          data: {
            sessions: [{ conversation_id: "R:1970325000123456", name: "核心群" }],
          },
        });
      }
      return null;
    };

    const sessionEnriched = await resolveWeWorkPaste(
      {
        kind: "messages",
        title: "2 条企业微信消息",
        subtitle: "R:1970325000123456 · 2024-11-25 16:00",
        text: "- msg1\n- msg2",
        plainText: "",
        messages: [
          { conversationId: "R:1970325000123456", sendTime: 1732550400 },
          { conversationId: "R:1970325000123456", sendTime: 1732550460 },
        ],
      },
      sessionsFallbackRunner,
    );
    expect(sessionEnriched?.subtitle).toBe("核心群 · 2024-11-25 16:00");
    expect(sessionEnriched?.text).toContain("会话: 核心群");
  });
});
