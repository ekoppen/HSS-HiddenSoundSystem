import React, { useEffect, useState } from 'react';
import { Speaker, Square } from 'lucide-react';

interface Peer {
  id: string;
  name: string;
  reachable: boolean;
  isPlaying: boolean;
  role: 'solo' | 'leader' | 'follower' | null;
  track: { title: string; artist: string; coverUrl?: string } | null;
}

interface MultiroomState {
  role: 'solo' | 'leader' | 'follower';
  leaderUrl: string | null;
  memberHubIds: string[];
}

const muted: React.CSSProperties = { font: 'var(--text-mono-sm)', color: 'var(--text-muted)' };

/**
 * "Andere HSS" in the SourcePicker: pick a hub that is playing and this hub
 * plays along, in sync (POST /api/multiroom/join; the other hub becomes the
 * leader). Fetches on open only — a join takes a few seconds anyway.
 */
export const PeerHubsTab: React.FC<{ onJoined: () => void }> = ({ onJoined }) => {
  const [peers, setPeers] = useState<Peer[] | null>(null);
  const [state, setState] = useState<MultiroomState | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = () => {
    fetch('/api/multiroom/peers')
      .then((r) => r.json())
      .then((d) => setPeers(d.peers || []))
      .catch((e) => {
        console.error('[Multiroom] Andere hubs ophalen mislukt:', e);
        setPeers([]);
      });
    fetch('/api/multiroom')
      .then((r) => r.json())
      .then(setState)
      .catch((e) => console.error('[Multiroom] Status ophalen mislukt:', e));
  };
  useEffect(load, []);

  const post = async (path: string, body: object, id: string) => {
    if (busy) return;
    setBusy(id);
    setError(null);
    try {
      const res = await fetch(path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
      if (data.errors?.length) setError(data.errors.join(' — '));
      setState(data);
      if (path.endsWith('/join')) onJoined();
    } catch (e: any) {
      console.error(`[Multiroom] ${path} mislukt:`, e);
      setError(e?.message || 'Mislukt');
    } finally {
      setBusy(null);
    }
  };

  if (!peers) return <p style={{ ...muted, textAlign: 'center', padding: '24px 0' }}>Andere hubs zoeken…</p>;

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
      {state?.role === 'follower' && (
        <button
          onClick={() => post('/api/multiroom/leave', {}, 'leave')}
          className="flex items-center justify-between"
          style={{ gap: 10, padding: 12, background: 'var(--accent-soft)', border: '1px solid var(--accent-soft-strong)', borderRadius: 'var(--radius-md)', textAlign: 'left' }}
        >
          <span style={{ font: 'var(--text-body-strong)', fontSize: 13, color: 'var(--accent)' }}>
            {busy === 'leave' ? 'Bezig…' : `Speelt mee met ${state.leaderUrl} — stoppen`}
          </span>
          <Square size={14} style={{ color: 'var(--accent)' }} fill="currentColor" />
        </button>
      )}
      {peers.map((p) => {
        const canJoin = p.reachable && p.isPlaying && p.role !== 'follower' && state?.role !== 'follower';
        const detail = !p.reachable
          ? 'Niet bereikbaar'
          : p.role === 'follower'
            ? 'Speelt zelf mee met een andere hub'
            : p.isPlaying && p.track
              ? `${p.track.title} — ${p.track.artist}`
              : 'Speelt niets';
        return (
          <button
            key={p.id}
            disabled={!canJoin || !!busy}
            onClick={() => post('/api/multiroom/join', { hubId: p.id }, p.id)}
            className="flex items-center justify-between min-w-0"
            style={{ gap: 10, padding: 12, background: 'var(--bg-inset)', borderRadius: 'var(--radius-md)', textAlign: 'left', opacity: canJoin ? 1 : 0.55, cursor: canJoin ? 'pointer' : 'default' }}
          >
            <div className="flex items-center min-w-0" style={{ gap: 10 }}>
              {p.track?.coverUrl && p.isPlaying ? (
                <img src={p.track.coverUrl} alt="" referrerPolicy="no-referrer" style={{ width: 36, height: 36, borderRadius: 6, objectFit: 'cover', flexShrink: 0 }} />
              ) : (
                <div style={{ width: 36, height: 36, borderRadius: 6, background: 'var(--bg-card)', display: 'flex', alignItems: 'center', justifyContent: 'center', flexShrink: 0 }}>
                  <Speaker size={16} style={{ color: 'var(--accent)' }} />
                </div>
              )}
              <div className="min-w-0">
                <div className="truncate" style={{ font: 'var(--text-body-strong)', fontSize: 13, color: 'var(--text-primary)' }}>{p.name}</div>
                <div className="truncate" style={muted}>{busy === p.id ? 'Aansluiten… (een paar seconden)' : detail}</div>
              </div>
            </div>
            {canJoin && <span style={{ ...muted, color: 'var(--accent)', flexShrink: 0 }}>Meespelen</span>}
          </button>
        );
      })}
      <p style={{ ...muted, margin: 0 }}>
        Speelt de andere hub via Spotify, dan valt die daar bij het aansluiten even weg; kies daar daarna opnieuw het apparaat.
      </p>
      {error && <div style={{ ...muted, color: 'var(--status-danger)' }}>{error}</div>}
    </div>
  );
};
