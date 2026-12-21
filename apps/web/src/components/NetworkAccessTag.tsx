import { Globe, Lock } from 'lucide-react';

/**
 * Whether a network is public (anyone can join, it can be listed under
 * discover) or private (invite only). A label, not a button.
 */
export default function NetworkAccessTag({ isPublic, long = false }: { isPublic: boolean; long?: boolean }) {
  const Icon = isPublic ? Globe : Lock;
  const word = isPublic ? 'public' : 'private';
  const detail = isPublic ? 'anyone can join' : 'invite only';
  return (
    <span
      title={`${word}: ${detail}`}
      style={{
        display: 'inline-flex',
        alignItems: 'center',
        gap: 4,
        padding: '0 5px',
        border: '1px solid currentColor',
        borderRadius: 2,
        font: '500 10.5px/16px "JetBrains Mono", ui-monospace, monospace',
        color: isPublic ? '#1f6b3a' : '#555',
        whiteSpace: 'nowrap',
        verticalAlign: 'middle',
      }}
    >
      <Icon size={10} strokeWidth={2.2} aria-hidden />
      {long ? `${word} · ${detail}` : word}
    </span>
  );
}
