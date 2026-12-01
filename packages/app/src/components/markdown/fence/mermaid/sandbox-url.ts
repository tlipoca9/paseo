export const MERMAID_SANDBOX_PATH = "/mermaid-sandbox.html";

export function resolveMermaidSandboxUrl(locationOrigin?: string | null): string {
  if (!locationOrigin || locationOrigin === "null") {
    return MERMAID_SANDBOX_PATH;
  }

  try {
    return new URL(MERMAID_SANDBOX_PATH, `${locationOrigin}/`).toString();
  } catch {
    return MERMAID_SANDBOX_PATH;
  }
}
