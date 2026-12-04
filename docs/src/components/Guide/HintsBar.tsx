import styles from './app.module.css';

// NV-8: the gesture hint bar. Dismissal is stored by the app (safe-storage.ts).

export default function HintsBar({ onDismiss }: { onDismiss(): void }) {
  return (
    <div className={styles.hints}>
      <p>Drag to orbit · Scroll to zoom · Click a node to open it · Esc to go back · / to search</p>
      <button type="button" className={styles.textButton} onClick={onDismiss}>
        Dismiss
      </button>
    </div>
  );
}
