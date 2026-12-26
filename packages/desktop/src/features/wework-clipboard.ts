import { execFile } from "node:child_process";

const REPORT = "WWKPrivatePBDataReportKey";
const RICH = "WWKPrivatePBDataKey_Rich";
const OPAQUE = "[富文本/卡片消息]";
const MAX_REPORT_BYTES = 8 << 20;
const MAX_REPORT_ENTRIES = 200;
const MAX_PROTO_FIELDS = 512;
const MAX_PREVIEW_PARTS = 64;

type Message = Partial<Record<"serverId" | "senderId" | "sequence" | "previewText", string>> &
  Partial<Record<"conversationType" | "contentType" | "sendTime", number>> & {
    conversationId: string;
  };
type ResolvedWeWorkPaste = Record<"title" | "subtitle" | "text", string>;
export type WeWorkClipboardData =
  | { kind: "partial"; plainText: string }
  | (ResolvedWeWorkPaste & { kind: "messages"; plainText: string; messages: Message[] });
export interface DesktopWeWorkClipboardReader {
  readBuffer(format: string): Buffer;
  readText?(): string;
}
interface ElectronAsyncClipboardLike {
  has(mimetype: string): Promise<boolean>;
  read(): Promise<{ readonly types: readonly string[]; getType(type: string): Promise<unknown> }[]>;
  readText(): Promise<string>;
}
export type WxWorkCliRunner = (args: readonly string[], ms: number) => Promise<string | null>;

function run(file: string, args: readonly string[], timeout: number, input?: Buffer) {
  return new Promise<string | null>((resolve) => {
    const opts = { timeout, killSignal: "SIGKILL" as const, maxBuffer: (input ? 32 : 2) << 20 };
    const child = execFile(file, args, opts, (err, stdout) => resolve(err ? null : stdout));
    child.stdin?.on("error", () => resolve(null)).end(input);
  });
}

async function readReport(bytes: Buffer) {
  if (bytes.length > MAX_REPORT_BYTES) return null;
  if (bytes.toString("latin1", 0, 8) !== "bplist00") return null;
  const convert = (format: string) =>
    run("/usr/bin/plutil", ["-convert", format, "-o", "-", "--", "-"], 750, bytes);
  const json = await convert("json");
  const parsed: unknown = json && JSON.parse(json);
  if (json) return Array.isArray(parsed) && parsed.length === 0 ? [] : null;
  // macOS rejects Data in JSON. plutil emits base64 in canonical XML for these reports.
  const xml = await convert("xml1");
  if (!xml?.match(/<plist version="1.0">\s*<(?:array|data)>/)) return null;
  const entries = xml.match(/(?<=^<data>|^\t<data>)[\s\w+/=]*(?=<\/data>)/gm);
  if (!entries || entries.length > MAX_REPORT_ENTRIES) return null;
  return entries.map((entry) => Buffer.from(entry, "base64"));
}

function fields(bytes: Buffer, maxField = 0x1fffffff) {
  const values: Record<number, bigint | undefined> = {};
  const chunks: [number, Buffer][] = [];
  let offset = 0;
  let count = 0;
  function varint() {
    let value = 0n;
    for (let shift = 0n; shift <= 63n; shift += 7n) {
      const byte = bytes.readUInt8(offset++);
      if (shift === 63n && byte > 1) break;
      value |= BigInt(byte & 127) << shift;
      if (byte < 128) return value;
    }
    throw Error("Invalid varint");
  }
  try {
    while (offset < bytes.length) {
      if (++count > MAX_PROTO_FIELDS) return null;
      const tag = Number(varint());
      const field = Math.floor(tag / 8);
      const wire = tag & 7;
      if (!field || field > maxField) return null;
      if (wire === 0) values[field] = varint();
      else if (wire === 1 || wire === 5) offset += wire === 1 ? 8 : 4;
      else if (wire === 2) {
        const length = Number(varint());
        if (!Number.isSafeInteger(length) || length < 0 || offset + length > bytes.length)
          return null;
        chunks.push([field, bytes.subarray(offset, offset + length)]);
        offset += length;
      } else return null;
    }
    return offset === bytes.length ? { values, chunks } : null;
  } catch {
    return null;
  }
}

function preview(bytes: Buffer, depth = 0): string[] {
  const nested = depth <= 4 && fields(bytes, 10000);
  if (nested) {
    const parts = nested.chunks
      .flatMap(([, chunk]) => preview(chunk, depth + 1))
      .slice(0, MAX_PREVIEW_PARTS);
    if (parts.length) return [...new Set(parts)];
  }
  const text = bytes.toString("utf8").replace(/\s+/g, " ").trim();
  if (/[\p{Cc}\ufffd]/u.test(text)) return [];
  return /[\p{L}\p{N}].*[\p{L}\p{N}]/u.test(text) ? [text] : [];
}
function decode(bytes: Buffer): Message | null {
  const parsed = fields(bytes);
  if (!parsed) return null;
  const payload = new Map(parsed.chunks).get(10);
  const { 2: server, 3: type, 4: id, 5: sequence, 6: sender, 7: content, 8: time } = parsed.values;
  if (id == null || (server == null && time == null && sender == null)) return null;
  const prefix = ["S:", "R:"][Number(type)] ?? "";
  const text = payload && preview(payload).join(" · ");
  return {
    conversationId: prefix + id,
    conversationType: type == null ? undefined : Number(type),
    serverId: server?.toString(),
    sequence: sequence?.toString(),
    senderId: sender?.toString(),
    contentType: content == null ? undefined : Number(content),
    sendTime: time == null ? undefined : Number(time),
    previewText: text ? truncate(text, 400) : undefined,
  };
}

const truncate = (text: string, limit: number) =>
  text.length > limit ? text.slice(0, limit - 1) + "…" : text;
const firstLine = (text: string) => text.trim().split(/\r?\n/, 1)[0].replace(/\s+/g, " ").trim();
const join = (...values: (string | undefined)[]) => values.filter(Boolean).join(" · ");
const iso = (time: number) => new Date(time * 1000).toJSON()?.slice(0, 19).replace("T", " ");
function shortTime(time?: number | string) {
  if (Number(time) > 0) return iso(Number(time))?.slice(0, 16) ?? String(time);
  if (typeof time !== "string") return undefined;
  return time.trim().replace(/^(\d{4}-\d\d-\d\d)[T ](\d\d:\d\d).*/, "$1 $2");
}
function metadata(parts: Record<string, string | number | undefined>) {
  const t = parts.send_time;
  const stamp = typeof t === "number" && t > 0 && iso(t);
  if (stamp) parts.send_time = `${t} (${stamp}Z)`;
  const labels = [];
  for (const [k, v] of Object.entries(parts)) if (v != null) labels.push(`${k}: ${v}`);
  return labels.join(", ");
}
const quoteLine = (line: string) => (line ? "> " + line : ">");
const quote = (body: string) => body.split(/\r?\n/).map(quoteLine).join("\n");
function messageText(messages: Message[], plain: string, gap: string) {
  const body = plain.trim() || (messages.length === 1 ? messages[0].previewText || OPAQUE : "");
  const lines = messages.map((m) => {
    const meta = metadata({
      conversation_id: m.conversationId,
      server_id: m.serverId,
      sequence: m.sequence,
      sender_id: m.senderId,
      send_time: m.sendTime,
    });
    return body ? `- ${meta}` : `- ${m.previewText || OPAQUE} (${meta})`;
  });
  return (body ? quote(body) + gap : "") + lines.join("\n");
}

async function snapshot(clipboard: ElectronAsyncClipboardLike | DesktopWeWorkClipboardReader) {
  if ("readBuffer" in clipboard) {
    const raw = clipboard.readBuffer(REPORT);
    return {
      report: raw.length > 0 && raw.length <= MAX_REPORT_BYTES ? raw : null,
      rich: !!clipboard.readBuffer(RICH).length,
    };
  }
  const mime = (key: string) => `electron application/osclipboard;format="${key}"`;
  const type = mime(REPORT);
  const [has, rich] = await Promise.all([clipboard.has(type), clipboard.has(mime(RICH))]);
  for (const item of has ? await clipboard.read() : []) {
    if (!item.types.includes(type)) continue;
    const blob = await item.getType(type).catch(() => null);
    if (!(blob instanceof Blob) || blob.size === 0 || blob.size > MAX_REPORT_BYTES) continue;
    const bytes = await blob.arrayBuffer().catch(() => null);
    if (bytes?.byteLength) return { report: Buffer.from(bytes), rich };
  }
  return { report: null, rich };
}
export async function readWeWorkClipboardDataAsync(
  clipboard: ElectronAsyncClipboardLike | DesktopWeWorkClipboardReader,
  platform: string,
  plainText?: string,
): Promise<WeWorkClipboardData | null> {
  if (platform !== "darwin") return null;
  try {
    const { report, rich } = await snapshot(clipboard);
    if (!report?.length && !rich) return null;
    plainText ||= (await Promise.resolve(clipboard.readText?.()).catch(() => "")) ?? "";
    const entries = report && (await readReport(report));
    const messages = entries?.map(decode).filter((m) => m !== null) ?? [];
    const first = messages[0];
    if (!first) {
      if (!plainText.trim() || (!rich && entries?.length !== 0)) return null;
      return { kind: "partial", plainText };
    }
    const single = firstLine(plainText) || first.previewText || "企业微信消息";
    const title = messages.length > 1 ? `${messages.length} 条企业微信消息` : truncate(single, 60);
    const subtitle = join(first.conversationId, shortTime(first.sendTime));
    const text =
      messageText(messages, plainText, "\n\n") +
      "\n\n如需上下文，可用 `wxwork` 按 `conversation_id` 和 `send_time` 查询。";
    return { kind: "messages", title, subtitle, text, messages, plainText };
  } catch {
    return null;
  }
}
export async function readWeWorkClipboardPasteAsync(
  clipboard: ElectronAsyncClipboardLike | DesktopWeWorkClipboardReader,
  platform: string,
  plainText?: string,
): Promise<string | null> {
  const data = await readWeWorkClipboardDataAsync(clipboard, platform, plainText);
  if (!data) return null;
  if (data.kind === "partial")
    return `${data.plainText.trim()}\n\n[来自企业微信，如需上下文可用 wxwork 按原句反查，未命中先同步]`;
  const body = messageText(data.messages, data.plainText, "\n");
  return `${body}\n[企业微信消息，如需上下文可用 wxwork 按 conversation_id/send_time 查询，未命中先同步]`;
}
function querySnippet(text: string) {
  let value = text.trim();
  if (/^https?:\/\/\S+$/i.test(value)) {
    value = value.replace(/[),.;!?]+$/, "");
    if (value.length > 80 && URL.canParse(value)) {
      const url = new URL(value);
      const compact = (url.host + url.pathname).replace(/\/+$/, "");
      if (compact.length >= 2) value = compact;
    }
  } else value = firstLine(value);
  return value.length >= 2 ? value.slice(0, 80).trim() : "";
}

type Row = Record<string, unknown>;
function get(row: Row, ...keys: string[]) {
  for (const v of keys.map((key) => row[key])) {
    if (typeof v === "string" && v.trim()) return v.trim();
    if (Number.isFinite(v)) return String(v);
  }
  return undefined;
}
function record(row: Row) {
  const time = row.send_time ?? row.timestamp ?? row.created_at;
  return {
    text: get(row, "text", "content"),
    ref: get(row, "ref"),
    id: get(row, "conversation_id", "chat_id", "session_id"),
    name: get(row, "conversation_name", "chat_name", "session_name", "conversation", "chat"),
    sender: get(row, "sender_name", "sender"),
    senderId: get(row, "sender_id"),
    serverId: get(row, "server_id"),
    sequence: get(row, "sequence"),
    time: typeof time === "string" || typeof time === "number" ? time : undefined,
  };
}
function resolved(item: ReturnType<typeof record>, fallback: string, first?: Message) {
  const body = item.text || fallback || OPAQUE;
  const id = item.id ?? first?.conversationId;
  const sender = item.senderId ?? first?.senderId;
  const label = item.sender;
  const time = item.time ?? first?.sendTime;
  const subtitle = join(item.name || id, item.sender || sender, shortTime(time));
  const meta = metadata({
    conversation: item.name,
    conversation_id: id,
    ref: item.ref,
    sender: label && sender && sender !== label ? `${label} (${sender})` : label,
    sender_id: item.sender ? undefined : sender,
    server_id: item.serverId ?? first?.serverId,
    sequence: item.sequence ?? first?.sequence,
    send_time: time,
  });
  const hint = "如需上下文，可用 `wxwork` 按 `conversation_id` / `ref` 查询。";
  const text = `${quote(body)}\n\n- ${meta}\n\n${hint}`;
  return { title: truncate(firstLine(body) || "企业微信消息", 60), subtitle, text };
}
const normalize = (text: string) => text.replace(/\s+/g, " ").trim().toLowerCase();
function epoch(time?: string | number) {
  if (Number.isFinite(Number(time))) return Number(time);
  return Math.floor(Date.parse(String(time)) / 1000) || 0;
}

export async function resolveWeWorkPaste(
  input: WeWorkClipboardData,
  runner: WxWorkCliRunner = (args, ms) => run("wxwork", args, ms),
  timeoutMs = 1500,
): Promise<ResolvedWeWorkPaste | null> {
  const deadline = Date.now() + timeoutMs;
  async function query(command: string, ...args: string[]): Promise<Row[]> {
    const remaining = deadline - Date.now();
    if (remaining <= 0) return [];
    const stdout = await runner(["--format", "json", command, ...args], remaining);
    const { ok, data } = JSON.parse(stdout || "{}") ?? {};
    if (ok !== true || !data) return [];
    const rows = Array.isArray(data[command]) ? data[command] : data.items;
    return Array.isArray(rows) ? rows.filter((r) => r && typeof r === "object") : [];
  }
  async function sessionName(id: string) {
    if (deadline - Date.now() < 300) return undefined;
    for (const row of await query("sessions", "-n", "50").catch(() => [])) {
      if (get(row, "conversation_id", "chat_id", "id") !== id) continue;
      const name = get(row, "name", "conversation_name", "title");
      if (name) return name;
    }
    return undefined;
  }
  async function search(body: string, first?: Message) {
    const snippet = querySnippet(body);
    if (!first && (input.kind === "messages" || !snippet)) return { items: [], matches: [] };
    const args = snippet ? ["query", snippet] : ["query"];
    if (first) args.push("--in", first.conversationId);
    const items = (await query("messages", ...args, "-n", "5").catch(() => [])).map(record);
    const needles = (first ? [snippet] : [snippet, body]).map(normalize);
    const contains = (text = "") => needles.some((n) => normalize(text).includes(n));
    const matches = items.filter((m) => snippet && contains(m.text));
    return { items, matches };
  }
  try {
    const first = input.kind === "messages" ? input.messages[0] : undefined;
    const body = input.plainText || first?.previewText || "";
    const { items, matches } = await search(body, first);
    if (input.kind === "partial") {
      matches.sort((a, b) => epoch(b.time) - epoch(a.time));
      return matches.length ? resolved(matches[0], body) : null;
    }
    if (!first) return null;
    const { serverId: id, sequence: seq } = first;
    const match =
      items.find((m) => (id && m.serverId === id) || (seq && m.sequence === seq)) ?? matches[0];
    const name =
      match?.name ?? items.find((m) => m.name)?.name ?? (await sessionName(first.conversationId));
    if (input.messages.length === 1 && match && [name, match.sender, match.ref].some(Boolean))
      return resolved({ ...match, name }, body, first);
    if (!name) return null;
    const subtitle = join(name, shortTime(first.sendTime));
    return { title: input.title, subtitle, text: `会话: ${name}\n\n${input.text}` };
  } catch {
    return null;
  }
}
