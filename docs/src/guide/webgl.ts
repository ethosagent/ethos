// WebGL probe (ST-3). The canvas factory is injected so this stays pure and testable.

export interface CanvasLike {
  getContext(id: string): unknown;
}

export function detectWebGL(createCanvas: () => CanvasLike): boolean {
  try {
    const canvas = createCanvas();
    return (canvas.getContext('webgl2') ?? canvas.getContext('webgl')) != null;
  } catch {
    // No document (SSR), or the browser blocks WebGL: both mean "draw the list".
    return false;
  }
}
