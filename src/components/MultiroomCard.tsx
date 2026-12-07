import React, { useEffect, useState } from 'react';
import { Speaker } from 'lucide-react';
import { Card, Toggle } from './ui';

interface KnownHub {
  id: string;
  name: string;
  hasApiKey: boolean;
}

interface MultiroomState {
  role: 'solo' | 'leader' | 'follower';
  leaderUrl: string | null;
  memberHubIds: string[];
}

const label: React.CSSProperties = {
  font: 'var(--text-label)',
  letterSpacing: 'var(--letter-label)',
  textTransform: 'uppercase',
};

// "Ook spelen in": one toggle per known hub that has an API key. Each flip
// sends the full desired member list to POST /api/multiroom/group, which
// makes this hub the leader (or dissolves the group at zero members).
// ponytail: state is read on mount and after each change, no polling — a
// group made from another device shows up after a reload.
export const MultiroomCard: React.FC = () => {
  const [hubs, setHubs] = useState<KnownHub[]>([]);
  const [state, setState] = useState<MultiroomState | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    Promise.all([fetch('/api/hubs').then((r) => r.json()), fetch('/api/multiroom').then((r) => r.json())])
      .then(([h, m]) => {
        setHubs((h.hubs || []).filter((hub: KnownHub) => hub.hasApiKey));
        setState(m);
      })
      .catch((e) => console.error('[Multiroom] Status ophalen mislukt:', e));
  }, []);

  if (!state || (hubs.length === 0 && state.role !== 'follower')) return null;

  const setMember = async (hubId: string, on: boolean) => {
    if (busyId) return;
    const hubIds = on ? [...state.memberHubIds, hubId] : state.memberHubIds.filter((id) => id !== hubId);
    setBusyId(hubId);
    setError(null);
    try {
      const res = await fetch('/api/multiroom/group', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ hubIds }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error([data.error || `HTTP ${res.status}`, ...(data.errors || [])].join(' — '));
      setState(data);
      if (data.errors?.length) setError(data.errors.join(' — '));
    } catch (e: any) {
      console.error('[Multiroom] Groep aanpassen mislukt:', e);
      setError(e?.message || 'Groep aanpassen mislukt');
    } finally {
      setBusyId(null);
    }
  };

  return (
    <Card>
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 14 }}>
        <Speaker size={15} style={{ color: 'var(--accent)' }} />
        <span style={{ ...label, color: 'var(--text-primary)' }}>Ook spelen in</span>
      </div>
      {state.role === 'follower' ? (
        <p style={{ font: 'var(--text-mono-sm)', color: 'var(--text-muted)', margin: 0 }}>
          Deze hub speelt mee met {state.leaderUrl}. Beheer de groep daar.
        </p>
      ) : (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
          {hubs.map((hub) => (
            <Toggle
              key={hub.id}
              checked={state.memberHubIds.includes(hub.id)}
              onChange={(on) => setMember(hub.id, on)}
              label={hub.name}
              description={busyId === hub.id ? 'Bezig…' : undefined}
            />
          ))}
          <p style={{ font: 'var(--text-mono-sm)', color: 'var(--text-muted)', margin: 0 }}>
            Let op: bij aan- of uitzetten valt Spotify even weg; kies daarna opnieuw dit apparaat. Radio speelt door.
          </p>
        </div>
      )}
      {error && <div style={{ font: 'var(--text-mono-sm)', color: 'var(--status-danger)', marginTop: 10 }}>{error}</div>}
    </Card>
  );
};
