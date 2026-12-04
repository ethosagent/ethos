import styles from './app.module.css';

// NV-1, NV-4: zoom, fit and reset. The keys are + - 0 r (keymap.ts).

export interface ViewControlsProps {
  onZoomIn(): void;
  onZoomOut(): void;
  onFit(): void;
  onReset(): void;
}

export default function ViewControls({ onZoomIn, onZoomOut, onFit, onReset }: ViewControlsProps) {
  return (
    <fieldset className={styles.viewControls}>
      <legend className={styles.srOnly}>View controls</legend>
      <button type="button" className={styles.button} onClick={onZoomIn}>
        Zoom in
      </button>
      <button type="button" className={styles.button} onClick={onZoomOut}>
        Zoom out
      </button>
      <button type="button" className={styles.button} onClick={onFit}>
        Fit
      </button>
      <button type="button" className={styles.button} onClick={onReset}>
        Reset view
      </button>
    </fieldset>
  );
}
