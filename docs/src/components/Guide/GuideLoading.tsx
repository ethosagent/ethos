import styles from './app.module.css';

// ST-1: the BrowserOnly and Suspense fallback. It has the map's size, so nothing shifts
// when the scene arrives, and it is plain text on a token colour.

export default function GuideLoading() {
  return (
    <div className={styles.loading} role="status">
      Loading the map…
    </div>
  );
}
