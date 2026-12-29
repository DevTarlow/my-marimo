import React, { useEffect, useRef } from 'react';

interface ModalDialogProps {
  open: boolean;
  onClose: () => void;
  ariaLabel?: string;
  ariaLabelledBy?: string;
  className?: string;
  lightDismiss?: boolean;
  children: React.ReactNode;
}

/**
 * Native modal <dialog> wrapper providing top-layer rendering, inert background,
 * focus containment/restoration, Esc dismissal, and a Safari pointerdown/up fallback
 * for `closedby="any"`.
 */
export const ModalDialog: React.FC<ModalDialogProps> = ({
  open,
  onClose,
  ariaLabel,
  ariaLabelledBy,
  className = '',
  lightDismiss = true,
  children
}) => {
  const ref = useRef<HTMLDialogElement | null>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  useEffect(() => {
    const dialog = ref.current;
    if (!dialog) return;

    if (open) {
      if (!dialog.open) {
        if (typeof dialog.showModal === 'function') {
          dialog.showModal();
        } else {
          dialog.setAttribute('open', '');
        }
      }
    } else if (dialog.open) {
      if (typeof dialog.close === 'function') {
        dialog.close();
      } else {
        dialog.removeAttribute('open');
      }
    }
  }, [open]);

  useEffect(() => {
    const dialog = ref.current;
    if (!dialog) return;

    const handleClose = () => {
      dialog.returnValue = '';
      onCloseRef.current();
    };

    dialog.addEventListener('close', handleClose);

    // Safari fallback for `closedby="any"`: test pointer coordinates against dialog rect,
    // requiring both pointerdown and pointerup outside so text-selection drags don't dismiss.
    let cleanupPointer: (() => void) | undefined;
    if (lightDismiss && !('closedBy' in HTMLDialogElement.prototype)) {
      let pressedOutside = false;
      const isOutside = (e: PointerEvent) => {
        const r = dialog.getBoundingClientRect();
        return e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom;
      };
      const onDown = (e: PointerEvent) => {
        pressedOutside = dialog.open && isOutside(e);
      };
      const onUp = (e: PointerEvent) => {
        if (pressedOutside && dialog.open && isOutside(e)) {
          dialog.close();
        }
        pressedOutside = false;
      };
      dialog.addEventListener('pointerdown', onDown);
      dialog.addEventListener('pointerup', onUp);
      cleanupPointer = () => {
        dialog.removeEventListener('pointerdown', onDown);
        dialog.removeEventListener('pointerup', onUp);
      };
    }

    return () => {
      dialog.removeEventListener('close', handleClose);
      cleanupPointer?.();
    };
  }, [lightDismiss]);

  if (!open) return null;

  return (
    <dialog
      ref={ref}
      className={`native-dialog ${className}`.trim()}
      aria-label={ariaLabelledBy ? undefined : ariaLabel}
      aria-labelledby={ariaLabelledBy}
      {...({ closedby: lightDismiss ? 'any' : 'closerequest' } as Record<string, unknown>)}
    >
      {children}
    </dialog>
  );
};
