import {
  createContext,
  lazy,
  Suspense,
  useCallback,
  useContext,
  useState,
  type ReactNode,
} from "react";
import { useStore } from "zustand";
import { createAddHostFlow, type AddHostOptions } from "./internal/model";

const LazyAddHostSessionView = lazy(() =>
  import("./internal/add-host-session-view").then((mod) => ({ default: mod.AddHostSessionView })),
);

const Context = createContext<ReturnType<typeof createAddHostFlow> | null>(null);

/** Owns the flow outside screen and appearance lifetimes. Callers own success navigation. */
export function AddHostProvider({ children }: { children: ReactNode }) {
  const [flow] = useState(createAddHostFlow);
  return <Context.Provider value={flow}>{children}</Context.Provider>;
}

export function AddHostFlowHost() {
  const flow = useContext(Context);
  if (!flow) throw new Error("AddHostFlowHost requires AddHostProvider");
  const session = useStore(flow.store, (state) => state.session);
  if (!session) {
    return null;
  }
  return (
    <Suspense fallback={null}>
      <LazyAddHostSessionView key={session.id} session={session} />
    </Suspense>
  );
}

export function useAddHost({ method, onAdded }: AddHostOptions = {}) {
  const flow = useContext(Context);
  if (!flow) throw new Error("useAddHost requires AddHostProvider");
  return useCallback(() => flow.open({ method, onAdded }), [flow, method, onAdded]);
}
