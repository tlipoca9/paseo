import type { UpdatePasteCards } from "./smart-paste";

/** Native inputs retain their platform clipboard handling. */
export function pasteLinkedClipboardText(
  _input: HTMLElement,
  _clipboard: Pick<DataTransfer, "getData"> | null,
  _update?: UpdatePasteCards,
  _disposed?: () => boolean,
): boolean {
  return false;
}
