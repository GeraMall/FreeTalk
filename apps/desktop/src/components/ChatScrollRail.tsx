import { useEffect, useRef, type PointerEvent as ReactPointerEvent, type RefObject } from 'react';

export function ChatScrollRail({
  scrollRef,
  contentRef,
}: {
  scrollRef: RefObject<HTMLDivElement | null>;
  contentRef: RefObject<HTMLDivElement | null>;
}) {
  const railRef = useRef<HTMLDivElement>(null);
  const thumbRef = useRef<HTMLDivElement>(null);
  const dragOffset = useRef(0);
  useEffect(() => {
    const scroll = scrollRef.current;
    const rail = railRef.current;
    const thumb = thumbRef.current;
    if (!scroll || !rail || !thumb) return;
    const sync = () => {
      const range = scroll.scrollHeight - scroll.clientHeight;
      rail.hidden = range <= 0;
      if (rail.hidden) return;
      const height = rail.clientHeight;
      const thumbHeight = Math.min(
        height,
        Math.max(36, (scroll.clientHeight / scroll.scrollHeight) * height),
      );
      thumb.style.height = `${thumbHeight}px`;
      thumb.style.transform = `translateY(${(Math.max(0, scroll.scrollTop) / range) * (height - thumbHeight)}px)`;
    };
    sync();
    scroll.addEventListener('scroll', sync, { passive: true });
    const observer = typeof ResizeObserver === 'undefined' ? undefined : new ResizeObserver(sync);
    observer?.observe(scroll);
    if (contentRef.current) observer?.observe(contentRef.current);
    return () => {
      scroll.removeEventListener('scroll', sync);
      observer?.disconnect();
    };
  }, [contentRef, scrollRef]);
  const scrollToPointer = (event: ReactPointerEvent<HTMLDivElement>) => {
    const scroll = scrollRef.current;
    const thumb = thumbRef.current;
    if (!scroll || !thumb) return;
    const rail = event.currentTarget.getBoundingClientRect();
    const travel = rail.height - thumb.offsetHeight;
    if (travel <= 0) return;
    const progress = Math.min(
      1,
      Math.max(0, (event.clientY - rail.top - dragOffset.current) / travel),
    );
    scroll.scrollTop = progress * (scroll.scrollHeight - scroll.clientHeight);
  };
  return (
    <div
      className="chat-scroll-rail"
      ref={railRef}
      hidden
      aria-hidden="true"
      onPointerDown={(event) => {
        const thumb = thumbRef.current;
        if (event.button !== 0 || !thumb) return;
        event.preventDefault();
        dragOffset.current =
          event.target === thumb
            ? event.clientY - thumb.getBoundingClientRect().top
            : thumb.offsetHeight / 2;
        event.currentTarget.setPointerCapture(event.pointerId);
        event.currentTarget.dataset.dragging = '';
        scrollToPointer(event);
      }}
      onPointerMove={(event) => {
        if (event.currentTarget.hasPointerCapture(event.pointerId)) scrollToPointer(event);
      }}
      onLostPointerCapture={(event) => {
        delete event.currentTarget.dataset.dragging;
      }}
    >
      <div className="chat-scroll-thumb" ref={thumbRef} />
    </div>
  );
}
