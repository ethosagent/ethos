// The phone tour's "Show details" sheet (G3). Pure, so the rules are testable without a DOM.

/** The sheet is open only for the step it was asked for; a step change or tour end closes it. */
export function detailsOpenFor(detailsStep: number | null, tourStep: number | null): boolean {
  return detailsStep !== null && detailsStep === tourStep;
}

/**
 * The DetailPanel's onClose. While the list shows the details sheet of a running tour, Close
 * only hides the sheet, so the tour keeps its step; anywhere else it is the reducer's `close`.
 */
export function panelCloseFor(opts: {
  view: 'map' | 'list';
  detailsOpen: boolean;
  hideDetails(): void;
  closeAll(): void;
}): () => void {
  return opts.view === 'list' && opts.detailsOpen ? opts.hideDetails : opts.closeAll;
}
