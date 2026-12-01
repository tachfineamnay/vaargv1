import type { ReactNode } from 'react';
import { AtelierBadge } from '../primitives/Badge';

export interface TrackingStage {
  id: string;
  label: string;
  detail?: ReactNode;
  timestamp?: string;
}

/** Displays only the fulfillment events supplied by the account API. */
export function OrderTrackingTimeline({ orderNumber, statusLabel, heading, stages }: {
  orderNumber: string;
  statusLabel: string;
  heading: string;
  stages: TrackingStage[];
}) {
  return (
    <div className="tracking-timeline rounded-xl bg-light-surface-container-low border border-light-outline-variant p-gutter-lg flex flex-col gap-5">
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-light-outline-variant pb-3.5">
        <div><span className="font-mono text-mono-sm text-light-secondary uppercase tracking-wider">{orderNumber}</span><h3 className="font-headline text-title-lg font-semibold text-espresso">{heading}</h3></div>
        <AtelierBadge variant="espresso">{statusLabel}</AtelierBadge>
      </div>
      <ol className="tracking-timeline__stages">
        {stages.map((stage) => <li key={stage.id}>
          <span className="tracking-timeline__marker" aria-hidden="true" />
          <div className="tracking-timeline__content"><div><strong>{stage.label}</strong>{stage.detail ? <div className="tracking-timeline__detail">{stage.detail}</div> : null}</div>{stage.timestamp ? <time className="font-mono text-mono-sm text-light-secondary">{stage.timestamp}</time> : null}</div>
        </li>)}
      </ol>
    </div>
  );
}
