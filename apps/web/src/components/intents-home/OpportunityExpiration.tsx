import { useState } from 'react';
import { Clock3 } from 'lucide-react';
import type { RadarCardItem } from '@/services/opportunities';

/** Remaining time when opened, alongside the fixed local deadline. No refresh timer. */
export function OpportunityExpiration({ item }: {
  item: Pick<RadarCardItem, 'status' | 'expiresAt'>;
}) {
  const [now] = useState(() => Date.now());
  const deadline = item.expiresAt ? new Date(item.expiresAt).getTime() : NaN;
  const active = ['pending', 'negotiating'].includes(item.status) && Number.isFinite(deadline);
  if (!active) return null;

  const remaining = deadline - now;
  const minutes = Math.ceil(remaining / 60_000);
  const hours = Math.ceil(remaining / 3_600_000);
  const days = Math.ceil(remaining / 86_400_000);
  const passed = remaining <= 0;
  const soon = !passed && remaining <= 86_400_000;
  const label = passed ? 'deadline passed'
    : minutes < 60 ? `expires in ${minutes}m`
    : hours <= 24 ? `expires in ${hours}h`
    : `expires in ${days}d`;
  const exact = new Date(deadline).toLocaleString(undefined, {
    month: 'short', day: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit', timeZoneName: 'short',
  });
  return (
    <span className="sv-expiration">
      <span className={`sv-expiry-chip${soon ? ' soon' : ''}${passed ? ' elapsed' : ''}`} title={`Deadline: ${exact}`}>
        <Clock3 size={12} strokeWidth={1.6} aria-hidden="true" />
        <time dateTime={new Date(deadline).toISOString()} aria-label={`${label}. Deadline: ${exact}`}>{label}</time>
      </span>
      <span className="sv-expiry-detail">{exact}</span>
    </span>
  );
}
