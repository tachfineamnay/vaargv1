import { cn } from '../utils/cn';

export type ToastTone = 'success' | 'info' | 'warning' | 'error';

export interface AtelierToastProps {
  message: string | null;
  tone?: ToastTone;
  bottomOffsetClass?: string;
  inlinePreview?: boolean;
  onDismiss?: () => void;
}

const ICON_BY_TONE: Record<ToastTone, { icon: string; colorClass: string }> = {
  success: { icon: 'check_circle', colorClass: 'text-champagne' },
  info: { icon: 'auto_awesome', colorClass: 'text-dark-secondary' },
  warning: { icon: 'schedule', colorClass: 'text-champagne' },
  error: { icon: 'error_outline', colorClass: 'text-dark-error' },
};

export function AtelierToast({
  message,
  tone = 'success',
  bottomOffsetClass = 'bottom-6',
  inlinePreview = false,
  onDismiss,
}: AtelierToastProps) {
  if (!message) return null;

  const { icon, colorClass } = ICON_BY_TONE[tone];

  return (
    <div
      role="status"
      aria-live="polite"
      className={cn(
        inlinePreview ? 'relative inline-flex w-fit' : `fixed ${bottomOffsetClass} right-6 z-50`,
        'px-4 py-2.5 rounded-full bg-espresso text-ivory border border-champagne/50 shadow-xl font-label text-label-md flex items-center gap-2 max-w-[calc(100vw-3rem)]'
      )}
    >
      <span className={cn('material-symbols-outlined text-title-md', colorClass)} aria-hidden="true">
        {icon}
      </span>
      <span>{message}</span>
      {onDismiss && (
        <button
          type="button"
          onClick={onDismiss}
          aria-label="Fermer la notification"
          className="ml-1 text-ivory/70 hover:text-ivory flex items-center cursor-pointer"
        >
          <span className="material-symbols-outlined text-body-md" aria-hidden="true">
            close
          </span>
        </button>
      )}
    </div>
  );
}
