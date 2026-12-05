import { useLayoutEffect, useRef, useState } from 'react';
import { PublicPlusMark } from './PublicPlusMark';
import './sidebar-plus-name.css';

/** In the compact footer the entire nickname takes priority over its Plus mark. */
export function SidebarPlusName({
  name,
  active,
  accountId,
}: {
  name: string;
  active: boolean;
  accountId: string;
}) {
  const lineRef = useRef<HTMLSpanElement>(null);
  const nameMeasureRef = useRef<HTMLElement>(null);
  const badgeRef = useRef<HTMLSpanElement>(null);
  const [badgeFits, setBadgeFits] = useState(true);

  useLayoutEffect(() => {
    if (!active) return;
    const line = lineRef.current;
    const nameMeasure = nameMeasureRef.current;
    const badge = badgeRef.current;
    if (!line || !nameMeasure || !badge) return;
    let disposed = false;
    let frame: number | undefined;
    const measure = () => {
      if (disposed) return;
      const available = line.getBoundingClientRect().width;
      // The probe includes the same CSS gap as the real row. All three rects
      // share its transforms/zoom, without estimating glyphs or a pixel cutoff.
      const nameAndGap = nameMeasure.getBoundingClientRect().width;
      const mark = badge.getBoundingClientRect().width;
      const known =
        Number.isFinite(available) &&
        available >= 0 &&
        [nameAndGap, mark].every((width) => Number.isFinite(width) && width > 0);
      const fits = !known || nameAndGap + mark <= available;
      setBadgeFits((current) => (current === fits ? current : fits));
    };
    const schedule = () => {
      if (disposed || frame !== undefined) return;
      if (typeof window.requestAnimationFrame !== 'function') {
        measure();
        return;
      }
      frame = window.requestAnimationFrame(() => {
        frame = undefined;
        measure();
      });
    };
    // Avoid a badge consuming nickname space for the first painted frame.
    measure();
    const observer =
      typeof ResizeObserver === 'undefined' ? undefined : new ResizeObserver(schedule);
    // The two probes keep their intrinsic widths whether the mark is shown or
    // hidden, so a visibility update cannot oscillate their observed geometry.
    for (const element of [line, nameMeasure, badge]) observer?.observe(element);
    window.addEventListener('resize', schedule);
    const fonts = document.fonts;
    void fonts?.ready.then(schedule);
    fonts?.addEventListener('loadingdone', schedule);
    return () => {
      disposed = true;
      if (frame !== undefined) window.cancelAnimationFrame(frame);
      observer?.disconnect();
      window.removeEventListener('resize', schedule);
      fonts?.removeEventListener('loadingdone', schedule);
    };
  }, [name, active, accountId]);

  return (
    <span ref={lineRef} className="sidebar-plus-name" data-plus={active ? true : undefined}>
      <strong className="sidebar-plus-name-label">{name}</strong>
      {active && (
        <>
          <span
            ref={badgeRef}
            className="sidebar-plus-name-badge"
            data-hidden={badgeFits ? undefined : true}
            aria-hidden={badgeFits ? undefined : true}
          >
            <PublicPlusMark active />
          </span>
          <strong
            ref={nameMeasureRef}
            className="sidebar-plus-name-measure"
            data-name={name}
            aria-hidden="true"
          />
        </>
      )}
    </span>
  );
}
