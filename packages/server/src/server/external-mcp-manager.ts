import { createHash } from "node:crypto";
import { readFile, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { SSEClientTransport, SseError } from "@modelcontextprotocol/sdk/client/sse.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import {
  StreamableHTTPClientTransport,
  StreamableHTTPError,
} from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { ErrorCode, McpError } from "@modelcontextprotocol/sdk/types.js";
import type { McpServerInfo, McpToolInfo } from "@getpaseo/protocol/messages";
import type pino from "pino";
import type { McpServerConfig } from "./agent/agent-sdk-types.js";
import { PASEO_MCP_SERVER_NAME } from "./agent/runtime-mcp-config.js";

export const DEFAULT_EXTERNAL_MCP_CONFIG_PATH = path.join(
  os.homedir(),
  ".config",
  "paseo-mcp",
  "servers.json",
);

const MAX_CONFIG_BYTES = 1024 * 1024;
const MAX_STDERR_TAIL_BYTES = 4096;
const MAX_TRANSPORT_ERROR_CHARS = 512;
const MAX_TOOL_LIST_PAGES = 20;
const DEFAULT_IDLE_TTL_MS = 5 * 60_000;
const DEFAULT_CONNECT_TIMEOUT_MS = 30_000;
const DEFAULT_LIST_TOOLS_TIMEOUT_MS = 15_000;
const DEFAULT_ALL_SERVERS_LIST_TIMEOUT_MS = 30_000;
const DEFAULT_CALL_TIMEOUT_MS = 120_000;
const MAX_CALL_TIMEOUT_MS = 600_000;
const DEFAULT_MAX_CONNECTIONS = 32;
const ALL_SERVERS_LIST_CONCURRENCY = 6;

const STREAMABLE_HTTP_FALLBACK_STATUSES = new Set([400, 404, 405, 406]);

const SAFE_STDIO_INHERITED_ENV_KEYS =
  process.platform === "win32"
    ? ([
        "APPDATA",
        "HOMEDRIVE",
        "HOMEPATH",
        "LOCALAPPDATA",
        "PATH",
        "PROCESSOR_ARCHITECTURE",
        "SYSTEMDRIVE",
        "SYSTEMROOT",
        "TEMP",
        "TMP",
        "USERNAME",
        "USERPROFILE",
        "PROGRAMFILES",
        "HTTP_PROXY",
        "HTTPS_PROXY",
        "NO_PROXY",
        "http_proxy",
        "https_proxy",
        "no_proxy",
        "SSL_CERT_FILE",
        "NODE_EXTRA_CA_CERTS",
      ] as const)
    : ([
        "HOME",
        "LOGNAME",
        "PATH",
        "SHELL",
        "TERM",
        "USER",
        "TMPDIR",
        "LANG",
        "LC_ALL",
        "LC_CTYPE",
        "XDG_CONFIG_HOME",
        "XDG_DATA_HOME",
        "XDG_CACHE_HOME",
        "HTTP_PROXY",
        "HTTPS_PROXY",
        "NO_PROXY",
        "http_proxy",
        "https_proxy",
        "no_proxy",
        "SSL_CERT_FILE",
        "NODE_EXTRA_CA_CERTS",
      ] as const);

const SENSITIVE_KEY_RE = /token|secret|key|auth|pass|cookie|credential/i;
const BEARER_TOKEN_RE = /\bBearer\s+[^\s"',;]+/gi;

export type ExternalMcpTransportKind = "stdio" | "http" | "sse";

export interface ResolvedExternalMcpServer {
  readonly name: string;
  readonly source: "config" | "agent";
  readonly transport: ExternalMcpTransportKind;
  readonly enabled: boolean;
  readonly fingerprint: string;
  readonly timeoutMs?: number;
  readonly command?: string;
  readonly args?: readonly string[];
  readonly env?: Readonly<Record<string, string>>;
  readonly cwd?: string;
  readonly url?: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly configError?: string;
}

export interface ExternalMcpConfigLoadResult {
  readonly servers: ReadonlyMap<string, ResolvedExternalMcpServer>;
  readonly configError?: string;
}

export interface ParsedMcpToolTarget {
  readonly server: string;
  readonly tool: string;
  /** True when the caller explicitly identified the server (flag, server/tool, or mcp__server__tool). */
  readonly explicit: boolean;
}

export interface ExternalMcpToolCallResult {
  readonly content: Array<Record<string, unknown>>;
  readonly structuredContent?: unknown;
  readonly isError?: boolean;
}

export interface ExternalMcpRawTool {
  readonly name: string;
  readonly title?: string;
  readonly description?: string;
  readonly inputSchema?: Record<string, unknown>;
}

export interface ConnectedExternalMcpClient {
  listTools(options?: { timeoutMs?: number; signal?: AbortSignal }): Promise<ExternalMcpRawTool[]>;
  callTool(
    name: string,
    args: Record<string, unknown>,
    options?: { timeoutMs?: number; signal?: AbortSignal },
  ): Promise<ExternalMcpToolCallResult>;
  close(): Promise<void>;
}

export interface ExternalMcpManagerOptions {
  configPath?: string;
  homeDir?: string;
  idleTtlMs?: number;
  connectTimeoutMs?: number;
  listToolsTimeoutMs?: number;
  defaultCallTimeoutMs?: number;
  maxConnections?: number;
  logger?: pino.Logger;
  now?: () => number;
  /** Optional custom client connector for unit tests. */
  connectClient?: (
    spec: ResolvedExternalMcpServer,
    hooks: { timeoutMs: number; onClose: () => void },
  ) => Promise<ConnectedExternalMcpClient>;
}

interface PooledConnection {
  readonly poolKey: string;
  readonly serverName: string;
  readonly source: "config" | "agent";
  readonly client: ConnectedExternalMcpClient;
  inFlightCalls: number;
  lastUsedAt: number;
  idleTimer: ReturnType<typeof setTimeout> | null;
  retired: boolean;
  closed: boolean;
  closePromise: Promise<void> | null;
  lastToolCount?: number;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function expandHomePrefix(homeDir: string, value: string): string {
  if (value === "~") return homeDir;
  if (value.startsWith("~/")) return path.join(homeDir, value.slice(2));
  return value;
}

function getErrorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  return String(error);
}

function shouldRetireConnectionOnError(error: unknown): boolean {
  if (error instanceof McpError) {
    return error.code === ErrorCode.ConnectionClosed || error.code === ErrorCode.RequestTimeout;
  }
  return true;
}

function hasControlChars(value: string, allowNewline = false): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (allowNewline && (code === 0x0a || code === 0x0d)) continue;
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

export function isValidExternalServerName(name: string): string | null {
  if (name.trim() === "" || name !== name.trim()) {
    return "server name must be non-empty without leading or trailing whitespace";
  }
  if (/\s/.test(name) || hasControlChars(name)) {
    return "server name must not contain whitespace or control characters";
  }
  if (name.includes("/") || name.includes("__")) {
    return 'server name must not contain "/" or "__"';
  }
  if (name.startsWith("_") || name.endsWith("_")) {
    return 'server name must not start or end with "_"';
  }
  if (name === PASEO_MCP_SERVER_NAME) {
    return 'server name "paseo" is reserved for built-in Paseo MCP tools';
  }
  return null;
}

export function buildSafeStdioEnv(
  serverEnv?: Readonly<Record<string, string>>,
  baseEnv: NodeJS.ProcessEnv = process.env,
): Record<string, string> {
  const safe: Record<string, string> = {};
  for (const key of SAFE_STDIO_INHERITED_ENV_KEYS) {
    const value = baseEnv[key];
    if (value === undefined || value.startsWith("()")) continue;
    safe[key] = value;
  }
  if (serverEnv) {
    for (const [key, value] of Object.entries(serverEnv)) {
      safe[key] = value;
    }
  }
  return safe;
}

function collectSpecSecrets(spec: ResolvedExternalMcpServer): string[] {
  const secrets = new Set<string>();
  if (spec.headers) {
    for (const value of Object.values(spec.headers)) {
      const trimmed = value.trim();
      if (trimmed.length >= 6) secrets.add(trimmed);
      const bearerMatch = /^Bearer\s+(.+)$/i.exec(trimmed);
      if (bearerMatch?.[1] && bearerMatch[1].trim().length >= 6) {
        secrets.add(bearerMatch[1].trim());
      }
    }
  }
  if (spec.env) {
    for (const [key, value] of Object.entries(spec.env)) {
      if (!SENSITIVE_KEY_RE.test(key)) continue;
      const trimmed = value.trim();
      if (trimmed.length >= 6) secrets.add(trimmed);
    }
  }
  return [...secrets].sort((a, b) => b.length - a.length);
}

export function redactSensitiveText(text: string, secrets: readonly string[] = []): string {
  let out = text.replace(BEARER_TOKEN_RE, "Bearer [REDACTED]");
  for (const secret of secrets) {
    if (secret.length > 0 && out.includes(secret)) {
      out = out.split(secret).join("[REDACTED]");
    }
  }
  return out;
}

function sanitizeHttpErrorMessage(
  error: unknown,
  serverName: string,
  secrets: readonly string[],
): string {
  if (error instanceof StreamableHTTPError) {
    const code = error.code !== undefined ? `HTTP ${error.code}` : "HTTP error";
    return `External MCP server "${serverName}" request failed (${code})`;
  }
  if (error instanceof SseError) {
    const code = error.code !== undefined ? `HTTP ${error.code}` : "SSE error";
    return `External MCP server "${serverName}" SSE connection failed (${code})`;
  }
  const redacted = redactSensitiveText(getErrorMessage(error), secrets);
  if (redacted.length <= MAX_TRANSPORT_ERROR_CHARS) return redacted;
  return `${redacted.slice(0, MAX_TRANSPORT_ERROR_CHARS)}...`;
}

function sortedStringRecord(
  record: Record<string, string> | undefined,
): Record<string, string> | undefined {
  if (!record) return undefined;
  const entries = Object.entries(record).sort(([a], [b]) => a.localeCompare(b));
  return entries.length > 0 ? Object.fromEntries(entries) : undefined;
}

function computeServerFingerprint(spec: {
  transport: ExternalMcpTransportKind;
  command?: string;
  args?: readonly string[];
  env?: Readonly<Record<string, string>>;
  cwd?: string;
  url?: string;
  headers?: Readonly<Record<string, string>>;
}): string {
  const canonical = JSON.stringify({
    transport: spec.transport,
    command: spec.command ?? null,
    args: spec.args ?? [],
    env: sortedStringRecord(spec.env ? { ...spec.env } : undefined) ?? null,
    cwd: spec.cwd ?? null,
    url: spec.url ?? null,
    headers: sortedStringRecord(spec.headers ? { ...spec.headers } : undefined) ?? null,
  });
  return createHash("sha256").update(canonical).digest("hex").slice(0, 16);
}

function parseStringRecord(
  value: unknown,
  fieldLabel: string,
): { ok: true; record?: Record<string, string> } | { ok: false; error: string } {
  if (value === undefined) return { ok: true };
  if (!isPlainObject(value)) {
    return { ok: false, error: `${fieldLabel} must be an object mapping strings to strings` };
  }
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(value)) {
    if (typeof v !== "string") {
      return { ok: false, error: `${fieldLabel}.${k} must be a string` };
    }
    if (hasControlChars(k) || hasControlChars(v, true)) {
      return { ok: false, error: `${fieldLabel}.${k} contains invalid control characters` };
    }
    out[k] = v;
  }
  return { ok: true, record: Object.keys(out).length > 0 ? out : undefined };
}

function parseArgsArray(
  value: unknown,
  fieldLabel: string,
): { ok: true; args?: string[] } | { ok: false; error: string } {
  if (value === undefined) return { ok: true };
  if (!Array.isArray(value)) {
    return { ok: false, error: `${fieldLabel} must be an array of strings` };
  }
  const out: string[] = [];
  for (let i = 0; i < value.length; i += 1) {
    const item = value[i];
    if (typeof item !== "string") {
      return { ok: false, error: `${fieldLabel}[${i}] must be a string` };
    }
    if (hasControlChars(item)) {
      return { ok: false, error: `${fieldLabel}[${i}] contains invalid control characters` };
    }
    out.push(item);
  }
  return { ok: true, args: out };
}

function makeInvalidServerSpec(
  name: string,
  source: "config" | "agent",
  transport: ExternalMcpTransportKind,
  configError: string,
): ResolvedExternalMcpServer {
  return {
    name,
    source,
    transport,
    enabled: false,
    fingerprint: `invalid:${createHash("sha256").update(configError).digest("hex").slice(0, 12)}`,
    configError,
  };
}

function parseEntryCommonMeta(
  name: string,
  entry: Record<string, unknown>,
): { ok: true; enabled: boolean; timeoutMs?: number } | { ok: false; error: string } {
  let enabled = true;
  if (entry.enabled !== undefined) {
    if (typeof entry.enabled !== "boolean") {
      return { ok: false, error: `Server "${name}": enabled must be a boolean` };
    }
    enabled = entry.enabled;
  }

  let timeoutMs: number | undefined;
  if (entry.timeoutSec !== undefined) {
    if (
      typeof entry.timeoutSec !== "number" ||
      !Number.isFinite(entry.timeoutSec) ||
      entry.timeoutSec <= 0 ||
      entry.timeoutSec > MAX_CALL_TIMEOUT_MS / 1000
    ) {
      return {
        ok: false,
        error: `Server "${name}": timeoutSec must be a positive number <= ${MAX_CALL_TIMEOUT_MS / 1000}`,
      };
    }
    timeoutMs = Math.round(entry.timeoutSec * 1000);
  }

  return { ok: true, enabled, ...(timeoutMs !== undefined ? { timeoutMs } : {}) };
}

function parseStdioServerEntry(
  name: string,
  entry: Record<string, unknown>,
  meta: { enabled: boolean; timeoutMs?: number },
  homeDir: string,
): ResolvedExternalMcpServer {
  if (entry.type !== undefined && entry.type !== "stdio") {
    return makeInvalidServerSpec(
      name,
      "config",
      "stdio",
      `Server "${name}": type "${String(entry.type)}" conflicts with "command"`,
    );
  }

  const rawCommand = entry.command as string;
  if (hasControlChars(rawCommand)) {
    return makeInvalidServerSpec(
      name,
      "config",
      "stdio",
      `Server "${name}": command contains invalid control characters`,
    );
  }
  const command = expandHomePrefix(homeDir, rawCommand);

  const parsedArgs = parseArgsArray(entry.args, `Server "${name}".args`);
  if (!parsedArgs.ok) {
    return makeInvalidServerSpec(name, "config", "stdio", parsedArgs.error);
  }

  const parsedEnv = parseStringRecord(entry.env, `Server "${name}".env`);
  if (!parsedEnv.ok) {
    return makeInvalidServerSpec(name, "config", "stdio", parsedEnv.error);
  }

  let cwd: string | undefined;
  if (entry.cwd !== undefined) {
    if (typeof entry.cwd !== "string" || entry.cwd.trim() === "" || hasControlChars(entry.cwd)) {
      return makeInvalidServerSpec(
        name,
        "config",
        "stdio",
        `Server "${name}": cwd must be a valid path`,
      );
    }
    cwd = expandHomePrefix(homeDir, entry.cwd);
  }

  const fingerprint = computeServerFingerprint({
    transport: "stdio",
    command,
    args: parsedArgs.args,
    env: parsedEnv.record,
    cwd,
  });

  return {
    name,
    source: "config",
    transport: "stdio",
    enabled: meta.enabled,
    fingerprint,
    ...(meta.timeoutMs !== undefined ? { timeoutMs: meta.timeoutMs } : {}),
    command,
    ...(parsedArgs.args !== undefined ? { args: parsedArgs.args } : {}),
    ...(parsedEnv.record !== undefined ? { env: parsedEnv.record } : {}),
    ...(cwd !== undefined ? { cwd } : {}),
  };
}

function parseHttpServerEntry(
  name: string,
  entry: Record<string, unknown>,
  meta: { enabled: boolean; timeoutMs?: number },
): ResolvedExternalMcpServer {
  let transport: "http" | "sse" = "http";
  if (entry.type !== undefined) {
    if (entry.type !== "http" && entry.type !== "sse") {
      return makeInvalidServerSpec(
        name,
        "config",
        "http",
        `Server "${name}": type "${String(entry.type)}" conflicts with "url"`,
      );
    }
    transport = entry.type;
  }

  const rawUrl = (entry.url as string).trim();
  let parsedUrl: URL;
  try {
    parsedUrl = new URL(rawUrl);
  } catch {
    return makeInvalidServerSpec(name, "config", transport, `Server "${name}": invalid URL`);
  }
  if (parsedUrl.protocol !== "http:" && parsedUrl.protocol !== "https:") {
    return makeInvalidServerSpec(
      name,
      "config",
      transport,
      `Server "${name}": URL protocol must be http: or https:`,
    );
  }
  if (parsedUrl.username || parsedUrl.password) {
    return makeInvalidServerSpec(
      name,
      "config",
      transport,
      `Server "${name}": URL must not contain embedded credentials; use headers or mcp-gateway --token-file`,
    );
  }

  const parsedHeaders = parseStringRecord(entry.headers, `Server "${name}".headers`);
  if (!parsedHeaders.ok) {
    return makeInvalidServerSpec(name, "config", transport, parsedHeaders.error);
  }

  const fingerprint = computeServerFingerprint({
    transport,
    url: rawUrl,
    headers: parsedHeaders.record,
  });

  return {
    name,
    source: "config",
    transport,
    enabled: meta.enabled,
    fingerprint,
    ...(meta.timeoutMs !== undefined ? { timeoutMs: meta.timeoutMs } : {}),
    url: rawUrl,
    ...(parsedHeaders.record !== undefined ? { headers: parsedHeaders.record } : {}),
  };
}

function parseSingleExternalMcpEntry(
  name: string,
  entry: unknown,
  homeDir: string,
): ResolvedExternalMcpServer {
  if (!isPlainObject(entry)) {
    return makeInvalidServerSpec(
      name,
      "config",
      "stdio",
      `Server "${name}" entry must be an object`,
    );
  }
  const meta = parseEntryCommonMeta(name, entry);
  if (!meta.ok) {
    return makeInvalidServerSpec(name, "config", "stdio", meta.error);
  }

  const hasCommand = typeof entry.command === "string" && entry.command.trim().length > 0;
  const hasUrl = typeof entry.url === "string" && entry.url.trim().length > 0;
  if (hasCommand && hasUrl) {
    return makeInvalidServerSpec(
      name,
      "config",
      "stdio",
      `Server "${name}" cannot specify both "command" and "url"`,
    );
  }
  if (!hasCommand && !hasUrl) {
    return makeInvalidServerSpec(
      name,
      "config",
      "stdio",
      `Server "${name}" must specify either non-empty "command" (stdio) or "url" (http/sse)`,
    );
  }

  return hasCommand
    ? parseStdioServerEntry(name, entry, meta, homeDir)
    : parseHttpServerEntry(name, entry, meta);
}

export function parseExternalMcpConfigText(
  rawText: string,
  homeDir = os.homedir(),
): ExternalMcpConfigLoadResult {
  if (rawText.trim() === "") {
    return { servers: new Map() };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    // Do not include raw JSON.parse snippets, which can echo secret fragments from malformed files.
    return {
      servers: new Map(),
      configError: "Invalid JSON in external MCP config",
    };
  }

  if (!isPlainObject(parsed)) {
    return {
      servers: new Map(),
      configError: "External MCP config must be a JSON object",
    };
  }

  const rawServers = parsed.mcpServers;
  if (rawServers === undefined) {
    return { servers: new Map() };
  }
  if (!isPlainObject(rawServers)) {
    return {
      servers: new Map(),
      configError: 'External MCP config field "mcpServers" must be a JSON object',
    };
  }

  const servers = new Map<string, ResolvedExternalMcpServer>();
  const configWarnings: string[] = [];

  for (const [name, entry] of Object.entries(rawServers)) {
    const nameError = isValidExternalServerName(name);
    if (nameError) {
      if (name === PASEO_MCP_SERVER_NAME) {
        configWarnings.push(`Ignored reserved server "${PASEO_MCP_SERVER_NAME}": ${nameError}`);
      } else {
        servers.set(name, makeInvalidServerSpec(name, "config", "stdio", nameError));
      }
      continue;
    }
    servers.set(name, parseSingleExternalMcpEntry(name, entry, homeDir));
  }

  return {
    servers,
    ...(configWarnings.length > 0 ? { configError: configWarnings.join("; ") } : {}),
  };
}

export function resolveAgentMcpServerSpecs(
  agentMcpServers: Record<string, McpServerConfig> | undefined,
  homeDir = os.homedir(),
): Map<string, ResolvedExternalMcpServer> {
  const result = new Map<string, ResolvedExternalMcpServer>();
  if (!agentMcpServers) return result;

  for (const [name, cfg] of Object.entries(agentMcpServers)) {
    if (isValidExternalServerName(name) !== null) continue;
    if (cfg.type === "stdio") {
      const command = expandHomePrefix(homeDir, cfg.command);
      const fingerprint = computeServerFingerprint({
        transport: "stdio",
        command,
        args: cfg.args,
        env: cfg.env,
      });
      result.set(name, {
        name,
        source: "agent",
        transport: "stdio",
        enabled: true,
        fingerprint,
        command,
        ...(cfg.args ? { args: [...cfg.args] } : {}),
        ...(cfg.env ? { env: { ...cfg.env } } : {}),
      });
    } else if (cfg.type === "http" || cfg.type === "sse") {
      try {
        const parsedUrl = new URL(cfg.url);
        if (
          (parsedUrl.protocol !== "http:" && parsedUrl.protocol !== "https:") ||
          parsedUrl.username ||
          parsedUrl.password
        ) {
          continue;
        }
      } catch {
        continue;
      }
      const fingerprint = computeServerFingerprint({
        transport: cfg.type,
        url: cfg.url,
        headers: cfg.headers,
      });
      result.set(name, {
        name,
        source: "agent",
        transport: cfg.type,
        enabled: true,
        fingerprint,
        url: cfg.url,
        ...(cfg.headers ? { headers: { ...cfg.headers } } : {}),
      });
    }
  }

  return result;
}

function stripLegacyPaseoPrefix(name: string): string {
  const trimmed = name.trim();
  if (trimmed.startsWith("mcp__paseo__")) return trimmed.slice("mcp__paseo__".length);
  if (trimmed.startsWith("mcp_paseo_")) return trimmed.slice("mcp_paseo_".length);
  if (trimmed.startsWith("paseo.")) return trimmed.slice("paseo.".length);
  return trimmed;
}

function assertValidTargetServerName(server: string): void {
  if (server === PASEO_MCP_SERVER_NAME) return;
  const err = isValidExternalServerName(server);
  if (err) {
    throw new Error(`Invalid MCP server name "${server}": ${err}`);
  }
}

/**
 * Parses an MCP tool target from an optional explicit server and a tool name string.
 * Fails closed on blank servers, malformed `<server>/<tool>`, or ambiguous `mcp__<server>__<tool>`.
 */
function finalizeParsedTarget(
  server: string,
  rawTool: string,
  explicit: boolean,
  originalInput: string,
): ParsedMcpToolTarget {
  const tool = server === PASEO_MCP_SERVER_NAME ? stripLegacyPaseoPrefix(rawTool) : rawTool;
  if (tool.length === 0) {
    throw new Error(`Invalid MCP tool target "${originalInput}": tool name must be non-empty.`);
  }
  return { server, tool, explicit };
}

export function parseMcpToolTarget(
  explicitServer: string | undefined,
  rawName: string,
): ParsedMcpToolTarget {
  const trimmedName = rawName.trim();
  if (trimmedName.length === 0) {
    throw new Error("MCP tool name must be non-empty.");
  }

  if (explicitServer !== undefined) {
    const trimmedServer = explicitServer.trim();
    if (trimmedServer.length === 0) {
      throw new Error("MCP server name must be non-empty.");
    }
    assertValidTargetServerName(trimmedServer);
    return finalizeParsedTarget(trimmedServer, trimmedName, true, trimmedName);
  }

  if (trimmedName.includes("/")) {
    const slashIdx = trimmedName.indexOf("/");
    const candidateServer = trimmedName.slice(0, slashIdx);
    const candidateTool = trimmedName.slice(slashIdx + 1).trim();
    if (slashIdx <= 0 || candidateTool.length === 0) {
      throw new Error(`Invalid MCP tool target "${trimmedName}": expected "<server>/<tool>".`);
    }
    assertValidTargetServerName(candidateServer);
    return finalizeParsedTarget(candidateServer, candidateTool, true, trimmedName);
  }

  if (trimmedName.startsWith("mcp__")) {
    const rest = trimmedName.slice("mcp__".length);
    const sepIdx = rest.indexOf("__");
    if (sepIdx <= 0 || sepIdx + 2 >= rest.length || rest[sepIdx + 2] === "_") {
      throw new Error(
        `Invalid prefixed MCP tool target "${trimmedName}": expected "mcp__<server>__<tool>".`,
      );
    }
    const candidateServer = rest.slice(0, sepIdx);
    const candidateTool = rest.slice(sepIdx + 2).trim();
    assertValidTargetServerName(candidateServer);
    return finalizeParsedTarget(candidateServer, candidateTool, true, trimmedName);
  }

  if (trimmedName.startsWith("mcp_paseo_") || trimmedName.startsWith("paseo.")) {
    return finalizeParsedTarget(PASEO_MCP_SERVER_NAME, trimmedName, true, trimmedName);
  }

  return {
    server: PASEO_MCP_SERVER_NAME,
    tool: trimmedName,
    explicit: false,
  };
}

function appendBoundedTail(
  current: string,
  chunk: string,
  maxBytes: number,
  secrets: readonly string[],
): string {
  // Redact before slicing so secrets split across chunk boundaries are scrubbed cleanly.
  const combined = redactSensitiveText(current + chunk, secrets);
  const buf = Buffer.from(combined, "utf8");
  if (buf.length <= maxBytes) return combined;
  const sliced = buf.subarray(buf.length - maxBytes).toString("utf8");
  return redactSensitiveText(sliced, secrets);
}

async function withTimeout<T>(
  operation: Promise<T>,
  timeoutMs: number,
  label: string,
  onTimeout?: () => void,
): Promise<T> {
  if (timeoutMs <= 0) {
    onTimeout?.();
    throw new Error(`${label} timed out`);
  }
  let timer: ReturnType<typeof setTimeout> | null = null;
  const timeoutPromise = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      onTimeout?.();
      reject(new Error(`${label} timed out after ${timeoutMs}ms`));
    }, timeoutMs);
    timer.unref();
  });
  try {
    return await Promise.race([operation, timeoutPromise]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function toSdkRequestOptions(timeoutMs?: number, signal?: AbortSignal) {
  if (timeoutMs === undefined && !signal) return undefined;
  return {
    ...(timeoutMs !== undefined ? { timeout: timeoutMs } : {}),
    ...(signal ? { signal } : {}),
  };
}

function toRawExternalTool(tool: {
  name: string;
  title?: string;
  description?: string;
  inputSchema?: unknown;
}): ExternalMcpRawTool {
  const out: ExternalMcpRawTool = { name: tool.name };
  if (tool.title) Object.assign(out, { title: tool.title });
  if (tool.description !== undefined) Object.assign(out, { description: tool.description });
  if (tool.inputSchema && isPlainObject(tool.inputSchema)) {
    Object.assign(out, { inputSchema: tool.inputSchema as Record<string, unknown> });
  }
  return out;
}

function normalizeToolCallContent(
  raw: Awaited<ReturnType<Client["callTool"]>>,
  isError: boolean,
  secrets: readonly string[],
): Array<Record<string, unknown>> {
  const maybeRedact = (text: string) => (isError ? redactSensitiveText(text, secrets) : text);
  const content: Array<Record<string, unknown>> = [];
  if (Array.isArray(raw.content)) {
    for (const item of raw.content) {
      if (isPlainObject(item)) {
        if (isError && item.type === "text" && typeof item.text === "string") {
          content.push({ ...item, text: maybeRedact(item.text) });
        } else {
          content.push(item);
        }
      } else {
        content.push({ type: "text", text: maybeRedact(String(item)) });
      }
    }
  } else if ("toolResult" in raw && raw.toolResult !== undefined) {
    const text =
      typeof raw.toolResult === "string" ? raw.toolResult : JSON.stringify(raw.toolResult, null, 2);
    content.push({ type: "text", text: maybeRedact(text) });
  }
  return content;
}

function wrapConnectedSdkClient(
  client: Client,
  options: {
    serverName: string;
    secrets: readonly string[];
    getStderrTail?: () => string;
  },
): ConnectedExternalMcpClient {
  const formatErr = (error: unknown): Error => {
    if (error instanceof McpError && !shouldRetireConnectionOnError(error)) {
      return new McpError(
        error.code,
        redactSensitiveText(error.message, options.secrets),
        error.data,
      );
    }

    const base = sanitizeHttpErrorMessage(error, options.serverName, options.secrets);
    const rawTail = options.getStderrTail?.().trim();
    const tail = rawTail ? redactSensitiveText(rawTail, options.secrets) : "";
    const message = tail && !base.includes(tail) ? `${base}\n[stderr]: ${tail}` : base;

    if (error instanceof McpError) {
      return new McpError(error.code, message, error.data);
    }
    return new Error(message, { cause: error });
  };

  return {
    async listTools(reqOptions) {
      const tools: ExternalMcpRawTool[] = [];
      const seenCursors = new Set<string>();
      const deadline =
        reqOptions?.timeoutMs !== undefined ? Date.now() + reqOptions.timeoutMs : null;
      let cursor: string | undefined;

      for (let page = 0; page < MAX_TOOL_LIST_PAGES; page += 1) {
        const remainingMs = deadline !== null ? deadline - Date.now() : undefined;
        if (remainingMs !== undefined && remainingMs <= 0) {
          throw new McpError(
            ErrorCode.RequestTimeout,
            `Listing tools from external MCP server "${options.serverName}" timed out`,
          );
        }
        let res: Awaited<ReturnType<Client["listTools"]>>;
        try {
          res = await client.listTools(
            cursor ? { cursor } : undefined,
            toSdkRequestOptions(remainingMs, reqOptions?.signal),
          );
        } catch (error) {
          throw formatErr(error);
        }
        for (const tool of res.tools) {
          tools.push(toRawExternalTool(tool));
        }
        const next = res.nextCursor;
        if (!next) {
          return tools;
        }
        if (seenCursors.has(next)) {
          throw new Error(
            `External MCP server "${options.serverName}" returned a cyclic tools/list pagination cursor`,
          );
        }
        seenCursors.add(next);
        cursor = next;
      }

      throw new Error(
        `External MCP server "${options.serverName}" exceeded maximum tools/list pagination limit (${MAX_TOOL_LIST_PAGES} pages)`,
      );
    },

    async callTool(name, args, reqOptions) {
      let raw: Awaited<ReturnType<Client["callTool"]>>;
      try {
        raw = await client.callTool(
          { name, arguments: args },
          undefined,
          reqOptions?.timeoutMs !== undefined || reqOptions?.signal
            ? {
                ...(reqOptions.timeoutMs !== undefined ? { timeout: reqOptions.timeoutMs } : {}),
                ...(reqOptions.signal ? { signal: reqOptions.signal } : {}),
              }
            : undefined,
        );
      } catch (error) {
        throw formatErr(error);
      }

      const isError = raw.isError === true;
      const content = normalizeToolCallContent(raw, isError, options.secrets);
      return {
        content,
        ...("structuredContent" in raw && raw.structuredContent !== undefined
          ? { structuredContent: raw.structuredContent }
          : {}),
        ...(isError ? { isError: true } : {}),
      };
    },

    async close() {
      await client.close().catch(() => undefined);
    },
  };
}

function attachClientCloseHook(client: Client, onClose: () => void): void {
  let notified = false;
  Object.assign(client, {
    onclose: () => {
      if (notified) return;
      notified = true;
      onClose();
    },
  });
}

function createCloseOnce(client: Client): () => Promise<void> {
  let closePromise: Promise<void> | null = null;
  return () => {
    if (!closePromise) {
      closePromise = client.close().catch(() => undefined);
    }
    return closePromise;
  };
}

async function connectStdioExternalClient(
  spec: ResolvedExternalMcpServer,
  connectDeadline: number,
  secrets: readonly string[],
  onClose: () => void,
): Promise<ConnectedExternalMcpClient> {
  if (!spec.command) {
    throw new Error(`External MCP server "${spec.name}" is missing a stdio command`);
  }
  const env = buildSafeStdioEnv(spec.env);
  const transport = new StdioClientTransport({
    command: spec.command,
    args: spec.args ? [...spec.args] : [],
    env,
    cwd: spec.cwd,
    stderr: "pipe",
  });

  let stderrTail = "";
  transport.stderr?.on("data", (chunk: Buffer | string) => {
    stderrTail = appendBoundedTail(
      stderrTail,
      typeof chunk === "string" ? chunk : chunk.toString("utf8"),
      MAX_STDERR_TAIL_BYTES,
      secrets,
    );
  });

  const client = new Client({ name: "paseo-mcp", version: "1.0.0" }, { capabilities: {} });
  attachClientCloseHook(client, onClose);
  const closeOnce = createCloseOnce(client);

  try {
    const remainingMs = connectDeadline - Date.now();
    await withTimeout(
      client.connect(transport, { timeout: Math.max(remainingMs, 1) }),
      remainingMs,
      `Connecting to external MCP server "${spec.name}"`,
      () => {
        void closeOnce();
      },
    );
  } catch (error) {
    // Await the shared closeOnce promise so timed-out stdio subprocesses are fully reaped.
    await closeOnce();
    const tail = redactSensitiveText(stderrTail.trim(), secrets);
    const message = redactSensitiveText(getErrorMessage(error), secrets);
    throw new Error(tail ? `${message}\n[stderr]: ${tail}` : message, { cause: error });
  }

  return wrapConnectedSdkClient(client, {
    serverName: spec.name,
    secrets,
    getStderrTail: () => stderrTail,
  });
}

async function connectSseExternalClient(
  spec: ResolvedExternalMcpServer,
  url: URL,
  requestInit: RequestInit | undefined,
  connectDeadline: number,
  secrets: readonly string[],
  onClose: () => void,
): Promise<ConnectedExternalMcpClient> {
  const remainingMs = connectDeadline - Date.now();
  if (remainingMs <= 0) {
    throw new Error(`Connecting to external MCP SSE server "${spec.name}" timed out`);
  }
  const transport = new SSEClientTransport(url, requestInit ? { requestInit } : undefined);
  const client = new Client({ name: "paseo-mcp", version: "1.0.0" }, { capabilities: {} });
  attachClientCloseHook(client, onClose);
  const closeOnce = createCloseOnce(client);
  try {
    await withTimeout(
      client.connect(transport, { timeout: remainingMs }),
      remainingMs,
      `Connecting to external MCP SSE server "${spec.name}"`,
      () => {
        void closeOnce();
      },
    );
  } catch (error) {
    await closeOnce();
    throw new Error(sanitizeHttpErrorMessage(error, spec.name, secrets), { cause: error });
  }
  return wrapConnectedSdkClient(client, { serverName: spec.name, secrets });
}

async function defaultConnectClient(
  spec: ResolvedExternalMcpServer,
  hooks: { timeoutMs: number; onClose: () => void },
): Promise<ConnectedExternalMcpClient> {
  const secrets = collectSpecSecrets(spec);
  const connectDeadline = Date.now() + hooks.timeoutMs;

  if (spec.transport === "stdio") {
    return connectStdioExternalClient(spec, connectDeadline, secrets, hooks.onClose);
  }

  if (!spec.url) {
    throw new Error(`External MCP server "${spec.name}" is missing a URL`);
  }
  const url = new URL(spec.url);
  const requestInit: RequestInit | undefined = spec.headers
    ? { headers: { ...spec.headers } }
    : undefined;

  if (spec.transport === "sse") {
    return connectSseExternalClient(
      spec,
      url,
      requestInit,
      connectDeadline,
      secrets,
      hooks.onClose,
    );
  }

  // Streamable HTTP with one automatic fallback to legacy SSE sharing connectDeadline.
  const httpTransport = new StreamableHTTPClientTransport(
    url,
    requestInit ? { requestInit } : undefined,
  );
  const httpClient = new Client({ name: "paseo-mcp", version: "1.0.0" }, { capabilities: {} });
  attachClientCloseHook(httpClient, hooks.onClose);
  const closeHttpOnce = createCloseOnce(httpClient);

  try {
    const remainingMs = connectDeadline - Date.now();
    await withTimeout(
      httpClient.connect(httpTransport, { timeout: Math.max(remainingMs, 1) }),
      remainingMs,
      `Connecting to external MCP HTTP server "${spec.name}"`,
      () => {
        void closeHttpOnce();
      },
    );
    return wrapConnectedSdkClient(httpClient, { serverName: spec.name, secrets });
  } catch (error) {
    await closeHttpOnce();
    if (
      error instanceof StreamableHTTPError &&
      error.code !== undefined &&
      STREAMABLE_HTTP_FALLBACK_STATUSES.has(error.code)
    ) {
      return connectSseExternalClient(
        spec,
        url,
        requestInit,
        connectDeadline,
        secrets,
        hooks.onClose,
      );
    }
    throw new Error(sanitizeHttpErrorMessage(error, spec.name, secrets), { cause: error });
  }
}

function resolveManagerSettings(options: ExternalMcpManagerOptions = {}) {
  return {
    configPath:
      options.configPath?.trim() ||
      process.env.PASEO_EXTERNAL_MCP_CONFIG?.trim() ||
      DEFAULT_EXTERNAL_MCP_CONFIG_PATH,
    homeDir: options.homeDir ?? os.homedir(),
    idleTtlMs: options.idleTtlMs ?? DEFAULT_IDLE_TTL_MS,
    connectTimeoutMs: options.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS,
    listToolsTimeoutMs: options.listToolsTimeoutMs ?? DEFAULT_LIST_TOOLS_TIMEOUT_MS,
    defaultCallTimeoutMs: options.defaultCallTimeoutMs ?? DEFAULT_CALL_TIMEOUT_MS,
    maxConnections: options.maxConnections ?? DEFAULT_MAX_CONNECTIONS,
    logger: options.logger,
    now: options.now ?? (() => Date.now()),
    connectClientImpl: options.connectClient ?? defaultConnectClient,
  };
}

export class ExternalMcpManager {
  readonly configPath: string;
  private readonly homeDir: string;
  private readonly idleTtlMs: number;
  private readonly connectTimeoutMs: number;
  private readonly listToolsTimeoutMs: number;
  private readonly defaultCallTimeoutMs: number;
  private readonly maxConnections: number;
  private readonly logger?: pino.Logger;
  private readonly now: () => number;
  private readonly connectClientImpl: NonNullable<ExternalMcpManagerOptions["connectClient"]>;

  private readonly pool = new Map<string, PooledConnection>();
  private readonly liveConnections = new Set<PooledConnection>();
  private readonly closingPromises = new Set<Promise<void>>();
  private readonly inFlightConnects = new Map<string, Promise<PooledConnection>>();
  private activeConfigPoolKeys = new Set<string>();
  private configLoadChain: Promise<void> = Promise.resolve();
  private lastRawConfigText: string | null = null;
  private lastConfigResult: ExternalMcpConfigLoadResult = { servers: new Map() };
  private closed = false;

  constructor(options?: ExternalMcpManagerOptions) {
    const resolved = resolveManagerSettings(options);
    this.configPath = resolved.configPath;
    this.homeDir = resolved.homeDir;
    this.idleTtlMs = resolved.idleTtlMs;
    this.connectTimeoutMs = resolved.connectTimeoutMs;
    this.listToolsTimeoutMs = resolved.listToolsTimeoutMs;
    this.defaultCallTimeoutMs = resolved.defaultCallTimeoutMs;
    this.maxConnections = resolved.maxConnections;
    this.logger = resolved.logger;
    this.now = resolved.now;
    this.connectClientImpl = resolved.connectClientImpl;
  }

  private poolKeyFor(spec: ResolvedExternalMcpServer): string {
    return `${spec.name}\0${spec.fingerprint}`;
  }

  private loadFileConfig(): Promise<ExternalMcpConfigLoadResult> {
    // Serialize reads so a slower older read can never overwrite a newer config snapshot.
    const next = this.configLoadChain.then(() => this.loadFileConfigSerialized());
    this.configLoadChain = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  private async loadFileConfigSerialized(): Promise<ExternalMcpConfigLoadResult> {
    let rawText: string;
    try {
      const info = await stat(this.configPath);
      if (info.size > MAX_CONFIG_BYTES) {
        const result: ExternalMcpConfigLoadResult = {
          servers: new Map(),
          configError: `External MCP config exceeds ${MAX_CONFIG_BYTES} bytes: ${this.configPath}`,
        };
        this.lastRawConfigText = null;
        this.lastConfigResult = result;
        this.reconcileConfigPool(result.servers);
        return result;
      }
      rawText = await readFile(this.configPath, "utf8");
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | undefined)?.code;
      if (code === "ENOENT") {
        if (this.lastRawConfigText !== null || this.lastConfigResult.configError !== undefined) {
          this.lastRawConfigText = null;
          this.lastConfigResult = { servers: new Map() };
          this.reconcileConfigPool(this.lastConfigResult.servers);
        }
        return this.lastConfigResult;
      }
      const result: ExternalMcpConfigLoadResult = {
        servers: new Map(),
        configError: `Failed to read external MCP config (${this.configPath}): ${getErrorMessage(error)}`,
      };
      this.lastRawConfigText = null;
      this.lastConfigResult = result;
      this.reconcileConfigPool(result.servers);
      return result;
    }

    if (rawText === this.lastRawConfigText) {
      return this.lastConfigResult;
    }

    const parsed = parseExternalMcpConfigText(rawText, this.homeDir);
    this.lastRawConfigText = rawText;
    this.lastConfigResult = parsed;
    this.reconcileConfigPool(parsed.servers);
    return parsed;
  }

  private reconcileConfigPool(
    currentServers: ReadonlyMap<string, ResolvedExternalMcpServer>,
  ): void {
    const activeKeys = new Set<string>();
    for (const spec of currentServers.values()) {
      if (spec.enabled && !spec.configError) {
        activeKeys.add(this.poolKeyFor(spec));
      }
    }
    this.activeConfigPoolKeys = activeKeys;

    for (const entry of this.liveConnections) {
      if (entry.source !== "config") continue;
      if (!activeKeys.has(entry.poolKey)) {
        this.retireEntry(entry);
      }
    }
  }

  private closeEntry(entry: PooledConnection): Promise<void> {
    entry.retired = true;
    if (entry.idleTimer) {
      clearTimeout(entry.idleTimer);
      entry.idleTimer = null;
    }
    if (this.pool.get(entry.poolKey) === entry) {
      this.pool.delete(entry.poolKey);
    }
    if (entry.closePromise) {
      return entry.closePromise;
    }
    entry.closed = true;
    const promise = entry.client
      .close()
      .catch(() => undefined)
      .finally(() => {
        this.liveConnections.delete(entry);
        this.closingPromises.delete(promise);
      });
    entry.closePromise = promise;
    this.closingPromises.add(promise);
    return promise;
  }

  private retireEntry(entry: PooledConnection): void {
    entry.retired = true;
    if (entry.idleTimer) {
      clearTimeout(entry.idleTimer);
      entry.idleTimer = null;
    }
    if (this.pool.get(entry.poolKey) === entry) {
      this.pool.delete(entry.poolKey);
    }
    if (entry.inFlightCalls === 0) {
      void this.closeEntry(entry);
    }
  }

  private async getEffectiveRegistry(agentMcpServers?: Record<string, McpServerConfig>): Promise<{
    servers: Map<string, ResolvedExternalMcpServer>;
    configError?: string;
  }> {
    const fileConfig = await this.loadFileConfig();
    const merged = new Map<string, ResolvedExternalMcpServer>(fileConfig.servers);
    const agentSpecs = resolveAgentMcpServerSpecs(agentMcpServers, this.homeDir);
    for (const [name, spec] of agentSpecs.entries()) {
      merged.set(name, spec);
    }
    return {
      servers: merged,
      ...(fileConfig.configError ? { configError: fileConfig.configError } : {}),
    };
  }

  async listServers(options?: { agentMcpServers?: Record<string, McpServerConfig> }): Promise<{
    servers: McpServerInfo[];
    configPath: string;
    configError?: string;
  }> {
    const { servers, configError } = await this.getEffectiveRegistry(options?.agentMcpServers);
    const infos: McpServerInfo[] = [];

    for (const spec of [...servers.values()].sort((a, b) => a.name.localeCompare(b.name))) {
      const poolKey = this.poolKeyFor(spec);
      const pooled = this.pool.get(poolKey);
      const connected = Boolean(pooled && !pooled.closed && !pooled.retired);
      infos.push({
        name: spec.name,
        source: spec.source,
        transport: spec.transport,
        enabled: spec.enabled,
        connected,
        ...(connected && pooled?.lastToolCount !== undefined
          ? { toolCount: pooled.lastToolCount }
          : {}),
        ...(spec.configError ? { error: spec.configError } : {}),
      });
    }

    return {
      servers: infos,
      configPath: this.configPath,
      ...(configError ? { configError } : {}),
    };
  }

  async getEnabledServerNames(options?: {
    agentMcpServers?: Record<string, McpServerConfig>;
  }): Promise<string[]> {
    const { servers } = await this.getEffectiveRegistry(options?.agentMcpServers);
    return [...servers.values()]
      .filter((spec) => spec.enabled && !spec.configError)
      .map((spec) => spec.name)
      .sort((a, b) => a.localeCompare(b));
  }

  private async ensureCapacityForNewConnect(deadlineMs: number): Promise<void> {
    while (this.liveConnections.size + this.inFlightConnects.size >= this.maxConnections) {
      let oldestIdle: PooledConnection | null = null;
      for (const entry of this.liveConnections) {
        if (entry.inFlightCalls > 0 || entry.closed) continue;
        if (!oldestIdle || entry.lastUsedAt < oldestIdle.lastUsedAt) {
          oldestIdle = entry;
        }
      }

      const remaining = deadlineMs - this.now();
      if (oldestIdle) {
        await withTimeout(
          this.closeEntry(oldestIdle),
          remaining,
          "Evicting idle external MCP connection",
        );
        continue;
      }

      if (this.closingPromises.size > 0) {
        await withTimeout(
          Promise.race(this.closingPromises),
          remaining,
          "Waiting for closing external MCP connection",
        );
        continue;
      }

      throw new Error(
        `External MCP connection pool limit reached (${this.maxConnections} active connections)`,
      );
    }
  }

  private checkoutLiveEntry(entry: PooledConnection): void {
    entry.inFlightCalls += 1;
    entry.lastUsedAt = this.now();
    if (entry.idleTimer) {
      clearTimeout(entry.idleTimer);
      entry.idleTimer = null;
    }
  }

  private armIdleTimer(entry: PooledConnection): void {
    if (entry.idleTimer) {
      clearTimeout(entry.idleTimer);
    }
    entry.idleTimer = setTimeout(() => {
      entry.idleTimer = null;
      if (entry.inFlightCalls === 0) {
        this.retireEntry(entry);
      }
    }, this.idleTtlMs);
    entry.idleTimer.unref();
  }

  private startNewConnection(
    spec: ResolvedExternalMcpServer,
    poolKey: string,
    connectTimeoutMs: number,
  ): Promise<PooledConnection> {
    let connectPromise: Promise<PooledConnection> | undefined;
    connectPromise = (async () => {
      try {
        let entryRef: PooledConnection | null = null;
        const client = await this.connectClientImpl(spec, {
          timeoutMs: connectTimeoutMs,
          onClose: () => {
            if (!entryRef) return;
            entryRef.closed = true;
            if (entryRef.idleTimer) {
              clearTimeout(entryRef.idleTimer);
              entryRef.idleTimer = null;
            }
            if (this.pool.get(poolKey) === entryRef) {
              this.pool.delete(poolKey);
            }
            this.liveConnections.delete(entryRef);
          },
        });

        if (this.closed) {
          await client.close().catch(() => undefined);
          throw new Error("External MCP manager is closed");
        }

        if (spec.source === "config" && !this.activeConfigPoolKeys.has(poolKey)) {
          await client.close().catch(() => undefined);
          throw new Error(
            `External MCP server "${spec.name}" configuration changed while connecting`,
          );
        }

        const entry: PooledConnection = {
          poolKey,
          serverName: spec.name,
          source: spec.source,
          client,
          inFlightCalls: 0,
          lastUsedAt: this.now(),
          idleTimer: null,
          retired: false,
          closed: false,
          closePromise: null,
        };
        entryRef = entry;
        this.liveConnections.add(entry);
        this.pool.set(poolKey, entry);
        // Arm idle TTL immediately so connections whose waiters already timed out are still reaped.
        this.armIdleTimer(entry);
        return entry;
      } finally {
        if (connectPromise && this.inFlightConnects.get(poolKey) === connectPromise) {
          this.inFlightConnects.delete(poolKey);
        }
      }
    })();

    this.inFlightConnects.set(poolKey, connectPromise);
    return connectPromise;
  }

  private async acquireConnection(
    spec: ResolvedExternalMcpServer,
    deadlineMs: number,
  ): Promise<{ entry: PooledConnection; reused: boolean }> {
    if (this.closed) {
      throw new Error("External MCP manager is closed");
    }

    const poolKey = this.poolKeyFor(spec);
    let connectPromise: Promise<PooledConnection> | undefined;
    let createdNew = false;

    while (!connectPromise) {
      if (this.closed) {
        throw new Error("External MCP manager is closed");
      }

      const existing = this.pool.get(poolKey);
      if (existing && !existing.closed && !existing.retired) {
        this.checkoutLiveEntry(existing);
        return { entry: existing, reused: true };
      }

      const inFlight = this.inFlightConnects.get(poolKey);
      if (inFlight) {
        connectPromise = inFlight;
        break;
      }

      // Atomic check-and-reserve: loop after awaiting eviction so concurrent callers cannot overshoot maxConnections.
      if (this.liveConnections.size + this.inFlightConnects.size >= this.maxConnections) {
        await this.ensureCapacityForNewConnect(deadlineMs);
        continue;
      }

      const remaining = deadlineMs - this.now();
      if (remaining <= 0) {
        throw new Error(`Connecting to external MCP server "${spec.name}" timed out`);
      }
      createdNew = true;
      const effectiveConnectTimeout = Math.min(this.connectTimeoutMs, remaining);
      connectPromise = this.startNewConnection(spec, poolKey, effectiveConnectTimeout);
    }

    const waitRemaining = deadlineMs - this.now();
    const entry = await withTimeout(
      connectPromise,
      waitRemaining,
      `Waiting to connect to external MCP server "${spec.name}"`,
    );

    if (this.closed || entry.closed) {
      throw new Error(`External MCP server "${spec.name}" closed during connect`);
    }

    this.checkoutLiveEntry(entry);
    if (deadlineMs - this.now() <= 0) {
      this.releaseConnection(entry);
      throw new Error(`External MCP request to "${spec.name}" timed out before dispatch`);
    }

    return { entry, reused: !createdNew };
  }

  private releaseConnection(entry: PooledConnection): void {
    entry.inFlightCalls = Math.max(0, entry.inFlightCalls - 1);
    entry.lastUsedAt = this.now();

    if (entry.retired || entry.closed || this.closed) {
      if (this.pool.get(entry.poolKey) === entry) {
        this.pool.delete(entry.poolKey);
      }
      if (entry.inFlightCalls === 0) {
        void this.closeEntry(entry);
      }
      return;
    }

    if (entry.inFlightCalls === 0) {
      this.armIdleTimer(entry);
    }
  }

  private requireRunnableSpec(
    serverName: string,
    servers: ReadonlyMap<string, ResolvedExternalMcpServer>,
    configError?: string,
  ): ResolvedExternalMcpServer {
    const spec = servers.get(serverName);
    if (!spec) {
      const available = [...servers.values()]
        .filter((item) => item.enabled && !item.configError)
        .map((item) => item.name)
        .sort((a, b) => a.localeCompare(b));
      const hintParts: string[] = [];
      if (available.length > 0) {
        hintParts.push(`Available external servers: ${available.join(", ")}`);
      } else if (configError) {
        hintParts.push(`Config error: ${configError}`);
      } else {
        hintParts.push(`No external servers configured in ${this.configPath}`);
      }
      throw new Error(`Unknown external MCP server: "${serverName}". ${hintParts.join(". ")}`);
    }
    if (spec.configError) {
      throw new Error(spec.configError);
    }
    if (!spec.enabled) {
      throw new Error(`External MCP server "${serverName}" is disabled in ${this.configPath}`);
    }
    return spec;
  }

  private async listToolsForSpec(
    spec: ResolvedExternalMcpServer,
    options?: {
      includeSchemas?: boolean;
      timeoutMs?: number;
      startMs?: number;
    },
  ): Promise<McpToolInfo[]> {
    const totalTimeoutMs = Math.min(
      options?.timeoutMs ?? this.listToolsTimeoutMs,
      MAX_CALL_TIMEOUT_MS,
    );
    const deadlineMs = (options?.startMs ?? this.now()) + totalTimeoutMs;

    const runOnce = async (): Promise<{ tools: ExternalMcpRawTool[]; reused: boolean }> => {
      const { entry, reused } = await this.acquireConnection(spec, deadlineMs);
      try {
        const remainingMs = deadlineMs - this.now();
        if (remainingMs <= 0) {
          throw new McpError(
            ErrorCode.RequestTimeout,
            `Listing tools from external MCP server "${spec.name}" timed out`,
          );
        }
        const tools = await entry.client.listTools({ timeoutMs: remainingMs });
        entry.lastToolCount = tools.length;
        return { tools, reused };
      } catch (error) {
        if (shouldRetireConnectionOnError(error)) {
          this.retireEntry(entry);
        }
        throw Object.assign(error instanceof Error ? error : new Error(getErrorMessage(error)), {
          __paseoReused: reused,
        });
      } finally {
        this.releaseConnection(entry);
      }
    };

    let rawTools: ExternalMcpRawTool[];
    try {
      rawTools = (await runOnce()).tools;
    } catch (error) {
      // Read-only listTools retries once if it failed on a stale pooled connection and budget remains.
      const wasReused = Boolean((error as { __paseoReused?: boolean } | undefined)?.__paseoReused);
      if (
        !wasReused ||
        this.closed ||
        !shouldRetireConnectionOnError(error) ||
        deadlineMs - this.now() <= 0
      ) {
        throw error;
      }
      this.logger?.debug(
        { server: spec.name, err: getErrorMessage(error) },
        "Retrying external MCP listTools on fresh connection",
      );
      rawTools = (await runOnce()).tools;
    }

    const scope: McpToolInfo["scope"] = spec.source === "agent" ? "agent" : "top-level";
    const includeSchemas = options?.includeSchemas === true;
    const mapped: McpToolInfo[] = [];
    for (const tool of rawTools) {
      const info: McpToolInfo = {
        server: spec.name,
        name: tool.name,
        description: tool.description ?? "",
        group: spec.name,
        scope,
      };
      if (tool.title) info.title = tool.title;
      if (includeSchemas && tool.inputSchema) info.inputSchema = tool.inputSchema;
      mapped.push(info);
    }
    return mapped;
  }

  async listToolsForServer(options: {
    server: string;
    includeSchemas?: boolean;
    timeoutMs?: number;
    agentMcpServers?: Record<string, McpServerConfig>;
  }): Promise<McpToolInfo[]> {
    const startMs = this.now();
    const { servers, configError } = await this.getEffectiveRegistry(options.agentMcpServers);
    const spec = this.requireRunnableSpec(options.server, servers, configError);
    return this.listToolsForSpec(spec, {
      includeSchemas: options.includeSchemas,
      timeoutMs: options.timeoutMs,
      startMs,
    });
  }

  async listToolsAllServers(options?: {
    includeSchemas?: boolean;
    timeoutMs?: number;
    agentMcpServers?: Record<string, McpServerConfig>;
  }): Promise<{
    tools: McpToolInfo[];
    serverErrors: Array<{ server: string; error: string }>;
  }> {
    const startMs = this.now();
    const totalTimeoutMs = Math.min(
      options?.timeoutMs ?? DEFAULT_ALL_SERVERS_LIST_TIMEOUT_MS,
      MAX_CALL_TIMEOUT_MS,
    );
    const deadlineMs = startMs + totalTimeoutMs;

    const { servers, configError } = await this.getEffectiveRegistry(options?.agentMcpServers);
    const enabledSpecs = [...servers.values()]
      .filter((spec) => spec.enabled && !spec.configError)
      .sort((a, b) => a.name.localeCompare(b.name));

    const tools: McpToolInfo[] = [];
    const serverErrors: Array<{ server: string; error: string }> = [];

    if (configError) {
      serverErrors.push({ server: "(config)", error: configError });
    }
    for (const spec of [...servers.values()].sort((a, b) => a.name.localeCompare(b.name))) {
      if (spec.configError) {
        serverErrors.push({ server: spec.name, error: spec.configError });
      }
    }

    let nextIndex = 0;
    const workerCount = Math.min(
      ALL_SERVERS_LIST_CONCURRENCY,
      Math.max(1, this.maxConnections),
      enabledSpecs.length,
    );
    const workers: Promise<void>[] = [];

    for (let i = 0; i < workerCount; i += 1) {
      workers.push(
        (async () => {
          while (nextIndex < enabledSpecs.length) {
            const spec = enabledSpecs[nextIndex++]!;
            const remainingMs = deadlineMs - this.now();
            if (remainingMs <= 0) {
              serverErrors.push({
                server: spec.name,
                error: `Listing tools from external MCP server "${spec.name}" timed out (overall deadline exceeded)`,
              });
              continue;
            }
            const perServerTimeoutMs = Math.min(this.listToolsTimeoutMs, remainingMs);
            try {
              const serverTools = await this.listToolsForSpec(spec, {
                includeSchemas: options?.includeSchemas,
                timeoutMs: perServerTimeoutMs,
                startMs: this.now(),
              });
              tools.push(...serverTools);
            } catch (error) {
              serverErrors.push({ server: spec.name, error: getErrorMessage(error) });
            }
          }
        })(),
      );
    }

    await Promise.all(workers);
    return { tools, serverErrors };
  }

  async callTool(options: {
    server: string;
    tool: string;
    arguments?: Record<string, unknown>;
    timeoutMs?: number;
    signal?: AbortSignal;
    agentMcpServers?: Record<string, McpServerConfig>;
  }): Promise<ExternalMcpToolCallResult> {
    const startMs = this.now();
    const { servers, configError } = await this.getEffectiveRegistry(options.agentMcpServers);
    const spec = this.requireRunnableSpec(options.server, servers, configError);
    const effectiveTimeoutMs = Math.min(
      options.timeoutMs ?? spec.timeoutMs ?? this.defaultCallTimeoutMs,
      MAX_CALL_TIMEOUT_MS,
    );
    const deadlineMs = startMs + effectiveTimeoutMs;

    const { entry } = await this.acquireConnection(spec, deadlineMs);
    try {
      const remainingMs = deadlineMs - this.now();
      if (remainingMs <= 0) {
        throw new McpError(
          ErrorCode.RequestTimeout,
          `Calling "${spec.name}/${options.tool}" timed out before dispatch`,
        );
      }
      // Never auto-retry callTool after dispatch to avoid double-executing side effects.
      return await entry.client.callTool(options.tool, options.arguments ?? {}, {
        timeoutMs: remainingMs,
        signal: options.signal,
      });
    } catch (error) {
      // Retire only on transport/timeout failures; preserve warm pools on JSON-RPC tool/arg errors.
      if (shouldRetireConnectionOnError(error)) {
        this.retireEntry(entry);
      }
      throw error;
    } finally {
      this.releaseConnection(entry);
    }
  }

  async close(): Promise<void> {
    this.closed = true;
    const liveEntries = [...this.liveConnections];
    for (const entry of liveEntries) {
      void this.closeEntry(entry);
    }

    // Wait for any in-flight connects to settle and ensure they close cleanly.
    const connects = [...this.inFlightConnects.values()].map(async (promise) => {
      try {
        const entry = await promise;
        await this.closeEntry(entry);
      } catch {
        // Connect already failed or self-closed after observing this.closed.
      }
    });
    await Promise.allSettled(connects);

    // Wait for all active, retired, and newly settled close operations to finish.
    while (this.closingPromises.size > 0) {
      await Promise.allSettled(this.closingPromises);
    }
  }
}
