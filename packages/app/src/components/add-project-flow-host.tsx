import { lazy, Suspense } from "react";
import { useAddProjectFlowStore } from "@/stores/add-project-flow-store";

const LazyAddProjectFlow = lazy(() =>
  import("@/add-project-flow").then((mod) => ({ default: mod.AddProjectFlow })),
);

export function AddProjectFlowHost() {
  const request = useAddProjectFlowStore((state) => state.request);
  const close = useAddProjectFlowStore((state) => state.close);

  if (!request) return null;

  return (
    <Suspense fallback={null}>
      <LazyAddProjectFlow key={request.id} request={request} onClose={close} />
    </Suspense>
  );
}
