import React, { useEffect, useRef } from 'react';
import { Plus, Trash2, X } from 'lucide-react';
import type { ChatThreadSummary } from '../lib/api';

interface SessionsDrawerProps {
  open: boolean;
  sessions: ChatThreadSummary[];
  activeChatId?: string;
  searchQuery: string;
  onSearchChange: (q: string) => void;
  onNewSession: () => void;
  onOpenSession: (id: string) => void;
  onDeleteSession: (id: string) => void;
  onClose: () => void;
}

/**
 * Native modal <dialog> scroll-snap swipe drawer:
 * - Two horizontal snap stops (open sheet, empty viewport spacer).
 * - Uses 100svh so iOS Safari address bar resizing doesn't jump mid-swipe.
 * - Includes JS fallbacks for `animation-timeline: scroll()` and `scroll-initial-target`.
 */
export const SessionsDrawer: React.FC<SessionsDrawerProps> = ({
  open,
  sessions,
  activeChatId,
  searchQuery,
  onSearchChange,
  onNewSession,
  onOpenSession,
  onDeleteSession,
  onClose
}) => {
  const dialogRef = useRef<HTMLDialogElement | null>(null);
  const scrollerRef = useRef<HTMLDivElement | null>(null);
  const sheetRef = useRef<HTMLElement | null>(null);
  const hasEnteredRef = useRef(false);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  const animateClose = () => {
    const scroller = scrollerRef.current;
    const dialog = dialogRef.current;
    if (!scroller || !dialog) return;
    if (scroller.scrollLeft >= scroller.scrollWidth - scroller.clientWidth - 2) {
      dialog.close();
      return;
    }
    scroller.scrollTo({ left: scroller.scrollWidth, behavior: 'auto' });
  };

  useEffect(() => {
    const dialog = dialogRef.current;
    const scroller = scrollerRef.current;
    const sheet = sheetRef.current;
    if (!dialog || !scroller || !sheet) return;

    let cancelled = false;

    const openDrawer = async () => {
      hasEnteredRef.current = false;
      if (!dialog.open) {
        if (typeof dialog.showModal === 'function') dialog.showModal();
        else dialog.setAttribute('open', '');
      }
      if (!CSS.supports?.('scroll-initial-target', 'nearest')) {
        scroller.scrollTo({ left: scroller.offsetWidth, behavior: 'instant' as ScrollBehavior });
        await new Promise((r) =>
          requestAnimationFrame(() => requestAnimationFrame(r))
        );
      }
      if (!cancelled && dialog.open) {
        scroller.scrollTo({ left: 0, behavior: 'auto' });
      }
    };

    if (open) {
      void openDrawer();
    } else if (dialog.open) {
      dialog.close();
    }

    return () => {
      cancelled = true;
    };
  }, [open]);

  useEffect(() => {
    const dialog = dialogRef.current;
    const scroller = scrollerRef.current;
    const sheet = sheetRef.current;
    if (!dialog || !scroller || !sheet) return;

    // IntersectionObserver watches when the sheet enters/leaves the viewport.
    const observer = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          if (entry.isIntersecting) {
            hasEnteredRef.current = true;
          } else if (hasEnteredRef.current && dialog.open) {
            dialog.close();
          }
        }
      },
      { root: scroller, threshold: 0.02 }
    );
    observer.observe(sheet);

    // Fallback backdrop fade when scroll-driven animations are unsupported.
    let onScroll: (() => void) | undefined;
    if (!CSS.supports?.('animation-timeline', 'scroll()')) {
      onScroll = () => {
        const w = sheet.offsetWidth || 1;
        const ratio = Math.max(0, Math.min(1, 1 - scroller.scrollLeft / w));
        dialog.style.setProperty('--drawer-backdrop', ratio.toFixed(3));
      };
      scroller.addEventListener('scroll', onScroll, { passive: true });
    }

    const onCancel = (e: Event) => {
      if (e.cancelable) {
        e.preventDefault();
        animateClose();
      }
    };

    const onCloseEvent = () => {
      hasEnteredRef.current = false;
      dialog.returnValue = '';
      dialog.style.removeProperty('--drawer-backdrop');
      onCloseRef.current();
    };

    const onBackdropClick = (e: MouseEvent) => {
      if (!sheet.contains(e.target as Node)) {
        animateClose();
      }
    };

    dialog.addEventListener('cancel', onCancel);
    dialog.addEventListener('close', onCloseEvent);
    dialog.addEventListener('click', onBackdropClick);

    return () => {
      observer.disconnect();
      if (onScroll) scroller.removeEventListener('scroll', onScroll);
      dialog.removeEventListener('cancel', onCancel);
      dialog.removeEventListener('close', onCloseEvent);
      dialog.removeEventListener('click', onBackdropClick);
    };
  }, [open]);

  if (!open) return null;

  return (
    <dialog ref={dialogRef} className="swipe-drawer" id="sessions-drawer" aria-label="Sessions">
      <div ref={scrollerRef} className="swipe-drawer__scroller">
        <aside ref={sheetRef} className="swipe-drawer__sheet">
          <div className="side-head">
            <h2>Sessions</h2>
            <div className="inline-row">
              <button type="button" className="btn-secondary btn-sm" onClick={onNewSession}>
                <Plus size={14} aria-hidden="true" /> New
              </button>
              <button
                type="button"
                className="icon-btn"
                onClick={animateClose}
                aria-label="Close sessions"
                autoFocus
              >
                <X size={16} />
              </button>
            </div>
          </div>

          <input
            className="text-input search-input"
            aria-label="Search saved conversations"
            placeholder="Search saved conversations…"
            value={searchQuery}
            onChange={(e) => onSearchChange(e.target.value)}
          />

          <div className="session-list">
            {sessions.length === 0 ? (
              <p className="muted-text empty-note">No saved sessions yet.</p>
            ) : (
              sessions.map((s) => (
                <div
                  key={s.id}
                  className={`session-row${s.id === activeChatId ? ' active' : ''}`}
                >
                  <button
                    type="button"
                    className="session-main"
                    onClick={() => onOpenSession(s.id)}
                  >
                    <div className="session-top">
                      <strong>{s.title}</strong>
                      {s.mode && <span className="mode-pill">{s.mode}</span>}
                    </div>
                    <span className="muted-text">{s.preview || `${s.messageCount} messages`}</span>
                  </button>
                  <button
                    type="button"
                    className="icon-btn danger"
                    aria-label={`Delete ${s.title}`}
                    onClick={() => onDeleteSession(s.id)}
                  >
                    <Trash2 size={14} />
                  </button>
                </div>
              ))
            )}
          </div>
        </aside>
      </div>
    </dialog>
  );
};
