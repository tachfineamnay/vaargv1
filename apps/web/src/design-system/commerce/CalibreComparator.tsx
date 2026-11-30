'use client';

export interface ComparatorColumn {
  id: string;
  name: string;
  pieceName: string;
  movement: string;
  diameter: string;
  priceDisplay: string;
  reserve?: string;
  engraving?: string;
  idealFor?: string;
}

export interface ComparatorModeOption {
  id: string;
  label: string;
}

export interface CalibreComparatorProps {
  eyebrow?: string;
  heading?: string;
  caption?: string;
  items: ComparatorColumn[];
  selectedId: string;
  onSelect: (item: ComparatorColumn) => void;
  modes?: ComparatorModeOption[];
  activeMode?: string;
  onSelectMode?: (modeId: string) => void;
  onRetainColumn?: (item: ComparatorColumn) => void;
  onInspectColumn?: (item: ComparatorColumn) => void;
  showExtendedSpecs?: boolean;
}

export function CalibreComparator({
  eyebrow = 'Expertise Horlogère',
  heading = 'Trois calibres à la loupe',
  caption = 'Sélection libre',
  items,
  selectedId,
  onSelect,
  modes,
  activeMode,
  onSelectMode,
  onRetainColumn,
  onInspectColumn,
  showExtendedSpecs = true,
}: CalibreComparatorProps) {
  const hasExtended =
    showExtendedSpecs &&
    items.some((item) => item.reserve || item.engraving || item.idealFor);

  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <span className="font-label text-label-md text-light-secondary uppercase tracking-widest">
            {eyebrow}
          </span>
          <h2 className="font-display text-headline-lg font-semibold text-espresso mt-1">
            {heading}
          </h2>
        </div>
        {modes && modes.length > 0 && onSelectMode ? (
          <div className="flex flex-wrap items-center gap-1.5" role="tablist" aria-label="Mode de comparaison">
            {modes.map((mode) => {
              const isActive = activeMode === mode.id;
              return (
                <button
                  key={mode.id}
                  type="button"
                  role="tab"
                  aria-selected={isActive}
                  onClick={() => onSelectMode(mode.id)}
                  className={`px-3 py-1 rounded-full font-label text-label-md transition-colors cursor-pointer ${
                    isActive
                      ? 'bg-espresso text-ivory'
                      : 'bg-light-surface-container-low text-light-on-surface-variant border border-light-outline-variant hover:border-espresso'
                  }`}
                >
                  {mode.label}
                </button>
              );
            })}
          </div>
        ) : (
          <span className="font-label text-label-md text-light-on-surface-variant">{caption}</span>
        )}
      </div>

      <div className="overflow-x-auto">
        <div className="min-w-[460px]">
          <div className="grid grid-cols-4 border-b border-light-outline-variant py-3 items-center gap-2">
            <span className="font-label text-label-md text-light-on-surface-variant uppercase">
              Modèle
            </span>
            {items.map((cal) => (
              <button
                key={cal.id}
                type="button"
                onClick={() => onSelect(cal)}
                className={`text-left font-headline text-title-lg transition-colors cursor-pointer ${
                  selectedId === cal.id
                    ? 'text-burgundy underline decoration-champagne underline-offset-4'
                    : 'text-espresso hover:text-light-secondary'
                }`}
              >
                {cal.name}
              </button>
            ))}
          </div>

          <div className="grid grid-cols-4 border-b border-light-outline-variant/60 py-3 items-center gap-2">
            <span className="font-label text-label-md text-light-on-surface-variant">
              Mouvement / Matière
            </span>
            {items.map((cal) => (
              <span key={cal.id} className="font-body text-body-md text-espresso">
                {cal.movement}
              </span>
            ))}
          </div>

          <div className="grid grid-cols-4 border-b border-light-outline-variant/60 py-3 items-center gap-2">
            <span className="font-label text-label-md text-light-on-surface-variant">
              Gabarit
            </span>
            {items.map((cal) => (
              <span key={cal.id} className="font-mono text-mono-sm text-espresso tabular-nums">
                {cal.diameter}
              </span>
            ))}
          </div>

          {hasExtended && (
            <>
              <div className="grid grid-cols-4 border-b border-light-outline-variant/60 py-3 items-center gap-2">
                <span className="font-label text-label-md text-light-on-surface-variant">
                  Réserve / Finition
                </span>
                {items.map((cal) => (
                  <span key={cal.id} className="font-body text-body-md text-light-on-surface-variant">
                    {cal.reserve || '—'}
                  </span>
                ))}
              </div>
              <div className="grid grid-cols-4 border-b border-light-outline-variant/60 py-3 items-center gap-2">
                <span className="font-label text-label-md text-light-on-surface-variant">
                  Gravure
                </span>
                {items.map((cal) => (
                  <span key={cal.id} className="font-label text-label-md text-espresso">
                    {cal.engraving || '—'}
                  </span>
                ))}
              </div>
            </>
          )}

          <div className="grid grid-cols-4 py-3 items-center gap-2">
            <span className="font-label text-label-md text-light-on-surface-variant">Tarif</span>
            {items.map((cal) => (
              <span
                key={cal.id}
                className="font-mono text-mono-sm text-light-secondary tabular-nums"
              >
                {cal.priceDisplay}
              </span>
            ))}
          </div>

          {(onRetainColumn || onInspectColumn) && (
            <div className="grid grid-cols-4 pt-3 border-t border-light-outline-variant/60 items-center gap-2">
              <span className="font-label text-label-md text-light-on-surface-variant">
                Action
              </span>
              {items.map((cal) => (
                <div key={cal.id} className="flex flex-wrap items-center gap-1.5">
                  {onRetainColumn && (
                    <button
                      type="button"
                      onClick={() => onRetainColumn(cal)}
                      className="px-3 py-1 rounded-full bg-espresso text-ivory hover:bg-light-secondary font-label text-label-md transition-colors cursor-pointer"
                    >
                      Retenir
                    </button>
                  )}
                  {onInspectColumn && (
                    <button
                      type="button"
                      onClick={() => onInspectColumn(cal)}
                      className="px-2.5 py-1 rounded-full border border-light-outline-variant text-espresso hover:border-espresso font-label text-label-md transition-colors cursor-pointer"
                    >
                      Détails
                    </button>
                  )}
                </div>
              ))}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
