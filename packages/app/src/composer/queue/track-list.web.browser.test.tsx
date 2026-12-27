import React, { act, useCallback, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { i18n } from "@/i18n/i18next";
import { QueueTrackList } from "./track-list.web";
import type { QueueRowView } from "./view";

void i18n;

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

let root: Root | null = null;
let container: HTMLDivElement | null = null;

beforeEach(() => {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  delete document.documentElement.dataset.paseoQueueDragging;
  root = null;
  container = null;
});

function makeRow(id: string, patch: Partial<QueueRowView> = {}): QueueRowView {
  return {
    id,
    state: "queued",
    icon: null,
    label: null,
    preview: `Message ${id}`,
    attachmentLabel: null,
    switchLabel: null,
    canEdit: true,
    canReorder: true,
    disabled: false,
    ...patch,
  };
}

function wait(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

function listTexts(): string[] {
  return Array.from(container?.querySelectorAll('[role="listitem"]') ?? []).map((el) =>
    (el.textContent ?? "").trim(),
  );
}

async function dragMouse(
  element: HTMLElement,
  deltaY: number,
  options?: { cancel?: boolean; onMidDrag?: () => void },
) {
  const rect = element.getBoundingClientRect();
  const x = rect.left + rect.width / 2;
  const y = rect.top + rect.height / 2;
  await act(async () => {
    element.dispatchEvent(
      new MouseEvent("mousedown", { bubbles: true, button: 0, clientX: x, clientY: y }),
    );
  });
  for (const step of [deltaY / 2, deltaY]) {
    await act(async () => {
      document.dispatchEvent(
        new MouseEvent("mousemove", { bubbles: true, clientX: x, clientY: y + step }),
      );
      await wait(20);
    });
  }
  options?.onMidDrag?.();
  if (options?.cancel) {
    await act(async () => {
      document.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, key: "Escape" }));
    });
    return;
  }
  await act(async () => {
    document.dispatchEvent(new MouseEvent("mouseup", { bubbles: true }));
  });
}

async function pressKey(target: EventTarget, code: string, key: string) {
  await act(async () => {
    target.dispatchEvent(
      new KeyboardEvent("keydown", { bubbles: true, cancelable: true, code, key }),
    );
    await wait(30);
  });
}

function StatefulQueueList({
  initialRows,
  onReorderSpy,
  onCancelSpy = vi.fn(),
  showDragHandles = true,
}: {
  initialRows: QueueRowView[];
  onReorderSpy: (orderedIds: readonly string[]) => void;
  onCancelSpy?: (id: string) => void;
  showDragHandles?: boolean;
}) {
  const [rows, setRows] = useState(initialRows);
  const handleEdit = useCallback(() => {}, []);
  const handleSendNow = useCallback(() => {}, []);
  const handleReorder = useCallback(
    (orderedIds: readonly string[]) => {
      onReorderSpy(orderedIds);
      setRows((current) => {
        const byId = new Map(current.map((row) => [row.id, row]));
        return orderedIds.map((id) => byId.get(id)!).filter(Boolean);
      });
    },
    [onReorderSpy],
  );
  return (
    <QueueTrackList
      rows={rows}
      showDragHandles={showDragHandles}
      isCompact={false}
      onEdit={handleEdit}
      onCancel={onCancelSpy}
      onSendNow={handleSendNow}
      onReorder={handleReorder}
    />
  );
}

describe("QueueTrackList on web", () => {
  it("reorders rows via mouse drag from handle or card body, toggles global grabbing state, and ignores action button clicks", async () => {
    const onReorder = vi.fn();
    const onCancel = vi.fn();
    act(() => {
      root?.render(
        <StatefulQueueList
          initialRows={[makeRow("a"), makeRow("b"), makeRow("c")]}
          onReorderSpy={onReorder}
          onCancelSpy={onCancel}
        />,
      );
    });

    const rows = Array.from(container!.querySelectorAll<HTMLElement>('[role="listitem"]'));
    expect(rows).toHaveLength(3);
    const stepY = rows[1]!.getBoundingClientRect().top - rows[0]!.getBoundingClientRect().top;

    // Clicking inside an action button must never initiate a drag.
    const cancelBtn = rows[0]!.querySelector<HTMLElement>('[aria-label="Cancel queued message"]');
    expect(cancelBtn).toBeTruthy();
    await dragMouse(cancelBtn!, stepY);
    expect(onReorder).not.toHaveBeenCalled();

    // Dragging row A down past row B from the card body reorders [a, b, c] -> [b, a, c]
    // and activates the viewport-wide grabbing lock while lifted.
    let sawGlobalDraggingFlag = false;
    await dragMouse(rows[0]!, stepY, {
      onMidDrag: () => {
        sawGlobalDraggingFlag = document.documentElement.dataset.paseoQueueDragging === "true";
      },
    });
    expect(sawGlobalDraggingFlag).toBe(true);
    expect(onReorder).toHaveBeenCalledWith(["b", "a", "c"]);
    expect(listTexts()).toEqual(["Message b", "Message a", "Message c"]);
    expect(document.documentElement.dataset.paseoQueueDragging).toBeUndefined();

    // Dragging row C up from its grip handle reorders [b, a, c] -> [b, c, a].
    const handleC = container!.querySelector<HTMLElement>('[data-testid="queue-drag-handle-c"]');
    expect(handleC).toBeTruthy();
    await dragMouse(handleC!, -stepY);
    expect(onReorder).toHaveBeenLastCalledWith(["b", "c", "a"]);
    expect(listTexts()).toEqual(["Message b", "Message c", "Message a"]);
  });

  it("supports keyboard reordering on the grip handle and Escape cancellation without mutating order", async () => {
    const onReorder = vi.fn();
    act(() => {
      root?.render(
        <StatefulQueueList initialRows={[makeRow("a"), makeRow("b")]} onReorderSpy={onReorder} />,
      );
    });

    const handleA = container!.querySelector<HTMLElement>('[data-testid="queue-drag-handle-a"]')!;
    expect(handleA.tagName).toBe("BUTTON");
    handleA.focus();

    // Space picks up, ArrowDown moves, Escape cancels without calling onReorder.
    await pressKey(handleA, "Space", " ");
    await pressKey(document, "ArrowDown", "ArrowDown");
    await pressKey(document, "Escape", "Escape");
    expect(onReorder).not.toHaveBeenCalled();
    expect(listTexts()).toEqual(["Message a", "Message b"]);

    // Space picks up, ArrowDown moves, Space drops and commits ["b", "a"].
    handleA.focus();
    await pressKey(handleA, "Space", " ");
    await pressKey(document, "ArrowDown", "ArrowDown");
    await pressKey(document, "Space", " ");
    expect(onReorder).toHaveBeenCalledWith(["b", "a"]);
    expect(listTexts()).toEqual(["Message b", "Message a"]);
  });

  it("blocks drops onto a dispatching row and omits handles when reordering is unavailable", async () => {
    const onReorder = vi.fn();
    act(() => {
      root?.render(
        <StatefulQueueList
          initialRows={[
            makeRow("d", { state: "dispatching", canReorder: false, disabled: true }),
            makeRow("a"),
            makeRow("b"),
          ]}
          onReorderSpy={onReorder}
        />,
      );
    });

    expect(container!.querySelector('[data-testid="queue-drag-handle-d"]')).toBeNull();
    const rows = Array.from(container!.querySelectorAll<HTMLElement>('[role="listitem"]'));
    const stepY = rows[1]!.getBoundingClientRect().top - rows[0]!.getBoundingClientRect().top;

    // Attempting to drag queued row A up onto dispatching row D must be ignored (no stuck order).
    await dragMouse(rows[1]!, -stepY);
    expect(onReorder).not.toHaveBeenCalled();
    expect(listTexts()).toEqual(["Message d", "Message a", "Message b"]);

    // Single-row queue renders no grip handles at all.
    act(() => {
      root?.render(
        <StatefulQueueList
          initialRows={[makeRow("solo", { canReorder: false })]}
          showDragHandles={false}
          onReorderSpy={onReorder}
        />,
      );
    });
    expect(container!.querySelector(".paseo-queue-grip")).toBeNull();
  });
});
