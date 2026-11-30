import { describe, expect, it, vi } from 'vitest';
import { detailsOpenFor, panelCloseFor } from '../../components/Guide/tour-sheet';

// G3: "Show details" then Close on a phone tour must not end the tour.

describe('detailsOpenFor', () => {
  it('is open only for the step the user asked details for', () => {
    expect(detailsOpenFor(null, null)).toBe(false);
    expect(detailsOpenFor(null, 2)).toBe(false);
    expect(detailsOpenFor(2, 2)).toBe(true);
  });

  it('closes by itself when the step changes or the tour ends (no reset effect, no flash)', () => {
    expect(detailsOpenFor(2, 3)).toBe(false);
    expect(detailsOpenFor(2, null)).toBe(false);
  });
});

describe('panelCloseFor', () => {
  it('on the list with details open, Close hides the sheet and does not dispatch close', () => {
    const hideDetails = vi.fn();
    const closeAll = vi.fn();
    panelCloseFor({ view: 'list', detailsOpen: true, hideDetails, closeAll })();
    expect(hideDetails).toHaveBeenCalledTimes(1);
    expect(closeAll).not.toHaveBeenCalled();
  });

  it('otherwise Close dispatches close (ends the tour on the map, as before)', () => {
    for (const opts of [
      { view: 'map' as const, detailsOpen: false },
      { view: 'list' as const, detailsOpen: false },
      { view: 'map' as const, detailsOpen: true },
    ]) {
      const hideDetails = vi.fn();
      const closeAll = vi.fn();
      panelCloseFor({ ...opts, hideDetails, closeAll })();
      expect(closeAll).toHaveBeenCalledTimes(1);
      expect(hideDetails).not.toHaveBeenCalled();
    }
  });
});
