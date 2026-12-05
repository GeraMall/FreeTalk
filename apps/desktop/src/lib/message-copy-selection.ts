import { useRef, type PointerEvent } from 'react';

/** Read only a selection contained entirely in the message whose menu is opening. */
export function selectedMessageText(message: HTMLElement): string | undefined {
  const selection = message.ownerDocument.getSelection();
  if (!selection || selection.isCollapsed || !selection.rangeCount) return undefined;
  for (let index = 0; index < selection.rangeCount; index++) {
    const range = selection.getRangeAt(index);
    if (!message.contains(range.startContainer) || !message.contains(range.endContainer))
      return undefined;
  }
  return selection.toString() || undefined;
}

export function useMessageCopySelection() {
  const pending = useRef<
    { message: HTMLElement; text: string | undefined; capturedAt: number } | undefined
  >(undefined);

  const capturePointerSelection = (event: PointerEvent<HTMLElement>) => {
    // Secondary pointerdown precedes the browser's focus/default action and contextmenu.
    pending.current =
      event.button === 2 || (event.button === 0 && event.ctrlKey)
        ? {
            message: event.currentTarget,
            text: selectedMessageText(event.currentTarget),
            capturedAt: Date.now(),
          }
        : undefined;
  };
  const takeSelection = (message: HTMLElement, pointerMenu = true) => {
    const snapshot = pending.current;
    pending.current = undefined;
    if (pointerMenu && snapshot?.message === message && Date.now() - snapshot.capturedAt < 2_000)
      return snapshot.text;
    return selectedMessageText(message);
  };
  return { capturePointerSelection, takeSelection };
}
