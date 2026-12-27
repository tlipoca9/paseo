import type { WSHelloMessage } from "../messages.js";

export interface InferMobileClientParams {
  clientType?: WSHelloMessage["clientType"];
  clientInfo?: WSHelloMessage["clientInfo"] | null;
  capabilities?: Record<string, unknown> | null;
  origin?: string;
  userAgent?: string;
  transport?: string;
}

const EXPLICIT_NON_MOBILE_CLIENT_TYPES = new Set<string>(["cli", "mcp", "hub"]);
const EXPLICIT_NON_MOBILE_APP_KINDS = new Set<string>(["desktop", "web", "hub"]);

function isExplicitNonMobile(params: InferMobileClientParams): boolean {
  if (params.capabilities && "browser_host" in params.capabilities) return true;
  if (params.origin === "paseo://app") return true;
  if (params.clientType && EXPLICIT_NON_MOBILE_CLIENT_TYPES.has(params.clientType)) return true;
  const appKind = params.clientInfo?.appKind;
  return typeof appKind === "string" && EXPLICIT_NON_MOBILE_APP_KINDS.has(appKind);
}

export function inferMobileClient(params: InferMobileClientParams): boolean {
  // Explicit non-mobile types must never fall through to Relay heuristics.
  if (isExplicitNonMobile(params)) return false;
  if (params.clientType === "mobile" || params.clientInfo?.appKind === "mobile") {
    return true;
  }
  const ua = params.userAgent ?? "";
  if (/\bElectron\b/i.test(ua)) return false;
  if (/\b(iPhone|iPad|Android|CFNetwork|okhttp)\b/i.test(ua)) return true;
  return (
    params.transport === "relay" &&
    !/\b(Macintosh|Windows NT|X11|Chrome\/|Firefox\/|Safari\/)\b/i.test(ua)
  );
}

export function inferMobileHello(
  hello: Pick<WSHelloMessage, "clientType" | "clientInfo" | "capabilities">,
  identity: Pick<InferMobileClientParams, "origin" | "userAgent" | "transport">,
): boolean {
  return inferMobileClient({
    clientType: hello.clientType,
    clientInfo: hello.clientInfo ?? null,
    capabilities: hello.capabilities ?? null,
    origin: identity.origin,
    userAgent: identity.userAgent,
    transport: identity.transport,
  });
}
