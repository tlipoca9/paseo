import type { ReactNode } from "react";

function HeadProvider({ children }: { children?: ReactNode }): ReactNode {
  return children ?? null;
}

function Head(): null {
  return null;
}

export default Object.assign(Head, { Provider: HeadProvider });
