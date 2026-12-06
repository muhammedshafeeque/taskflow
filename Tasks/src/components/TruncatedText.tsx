import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';

/** Wait before showing, so moving the pointer across a list doesn't flash tooltips. */
const SHOW_DELAY_MS = 250;
/** Space between the text and the tooltip, and the least space kept from the window's edges. */
const GAP = 6;
const EDGE = 8;

function isCutOff(el: HTMLElement): boolean {
  return el.scrollWidth > el.clientWidth + 1;
}

interface TruncatedTextProps {
  text: string;
  /** Classes for the text; it is always cut to one line with an ellipsis. Add `block` where it isn't a flex item. */
  className?: string;
}

/**
 * One line of text cut off with an ellipsis that shows the whole text in a tooltip when you point at it, or focus
 * the link or button it sits in, but only when it is actually cut off (AUT-71). Used for issue titles in lists,
 * boards and cards, so the full title can be read without opening the issue.
 */
export default function TruncatedText({ text, className = '' }: TruncatedTextProps) {
  const ref = useRef<HTMLSpanElement>(null);
  const tipRef = useRef<HTMLDivElement>(null);
  const timer = useRef<number | undefined>(undefined);
  const [anchor, setAnchor] = useState<DOMRect | null>(null);

  function hide() {
    window.clearTimeout(timer.current);
    setAnchor(null);
  }

  function show() {
    const el = ref.current;
    window.clearTimeout(timer.current);
    if (!el || !isCutOff(el)) return;
    timer.current = window.setTimeout(() => setAnchor(el.getBoundingClientRect()), SHOW_DELAY_MS);
  }

  // Keyboard users get it too: focusing the link or button around the text shows it.
  useEffect(() => {
    const host = ref.current?.closest<HTMLElement>('a, button, [tabindex]');
    if (!host) return;
    const onFocus = () => {
      if (host.matches(':focus-visible')) show();
    };
    host.addEventListener('focus', onFocus);
    host.addEventListener('blur', hide);
    return () => {
      host.removeEventListener('focus', onFocus);
      host.removeEventListener('blur', hide);
    };
  });

  useEffect(() => () => window.clearTimeout(timer.current), []);

  // While shown, scrolling, resizing or Escape closes it (it would otherwise be left floating in the wrong place).
  useEffect(() => {
    if (!anchor) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') hide();
    };
    window.addEventListener('scroll', hide, true);
    window.addEventListener('resize', hide);
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('scroll', hide, true);
      window.removeEventListener('resize', hide);
      window.removeEventListener('keydown', onKey);
    };
  }, [anchor]);

  // Place it above the text (below when there's no room), kept inside the window, once its size is known.
  useLayoutEffect(() => {
    const tip = tipRef.current;
    if (!anchor || !tip) return;
    const { width, height } = tip.getBoundingClientRect();
    const left = Math.max(EDGE, Math.min(anchor.left, window.innerWidth - width - EDGE));
    const above = anchor.top - height - GAP;
    const top = above >= EDGE ? above : anchor.bottom + GAP;
    tip.style.left = `${left}px`;
    tip.style.top = `${top}px`;
    tip.style.visibility = 'visible';
  }, [anchor]);

  return (
    <>
      <span ref={ref} className={`truncate ${className}`} onMouseEnter={show} onMouseLeave={hide} onPointerDown={hide}>
        {text}
      </span>
      {anchor &&
        createPortal(
          <div
            ref={tipRef}
            role="tooltip"
            style={{ left: 0, top: 0, visibility: 'hidden' }}
            className="pointer-events-none fixed z-[1000] max-w-[min(28rem,calc(100vw-1rem))] whitespace-normal break-words rounded-md border border-[color:var(--border-subtle)] bg-[color:var(--bg-elevated)] px-2.5 py-1.5 text-xs font-normal leading-snug text-[color:var(--text-primary)] shadow-lg"
          >
            {text}
          </div>,
          document.body
        )}
    </>
  );
}
