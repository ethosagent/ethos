import { KIND_STYLE, type KindShape, type NodeKind } from '../../guide/kinds';

// The kind glyph: one inline SVG per KIND_STYLE shape, drawn in the node's own token so the
// panel badge, the legend swatch and the list rows always match the 3D mesh (CP-2).

function Shape({ shape }: { shape: KindShape }) {
  switch (shape) {
    case 'sphere':
      return <circle cx="6" cy="6" r="5" />;
    case 'octahedron':
      return <path d="M6 1 L11 6 L6 11 L1 6 Z" />;
    case 'box':
      return <rect x="1.5" y="1.5" width="9" height="9" rx="1" />;
    case 'cylinder':
      return <rect x="2" y="1" width="8" height="10" rx="4" />;
    case 'cone':
      return <path d="M6 1 L11 11 L1 11 Z" />;
    case 'plane':
      return <path d="M3.5 2 L11 2 L8.5 10 L1 10 Z" />;
  }
}

export default function KindGlyph({ kind, token }: { kind: NodeKind; token: string }) {
  return (
    <svg
      viewBox="0 0 12 12"
      width="12"
      height="12"
      fill="currentColor"
      aria-hidden="true"
      focusable="false"
      style={{ color: `var(${token})`, flexShrink: 0 }}
    >
      <Shape shape={KIND_STYLE[kind].shape} />
    </svg>
  );
}
