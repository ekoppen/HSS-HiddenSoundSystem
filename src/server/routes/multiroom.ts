// Multiroom group control. The hub you click "group" on becomes the leader
// and tells each chosen hub to follow it, authenticating with the API key
// stored for that hub in known_hubs. See services/multiroom.ts for what
// leader/follower actually do to the audio chain.
import dns from 'dns/promises';
import express from 'express';
import { getDbKnownHubs, getDbKnownHubWithKey } from '../../../db.ts';
import { stopLocal } from '../../services/localPlayer.ts';
import {
  becomeFollower,
  becomeLeader,
  findHubByAddress,
  getMultiroomState,
  normalizeHost,
  ownAddresses,
  resetToSolo,
  setMemberHubIds,
} from '../../services/multiroom.ts';
import {
  broadcastWebSocket,
  cancelPendingAutoStopCast,
  clearSpotifyToStandby,
  exitCastStandby,
  maybeAutoCast,
  playbackState,
  PORT,
  requireAudioPermission,
} from '../state.ts';

const router = express.Router();
// A follow makes the other hub restart systemd units — give it time. A
// join-request waits for the leader to restart its own units *and* follow
// us back, hence the margin.
const HUB_REQUEST_TIMEOUT_MS = 30_000;

type KnownHubWithKey = NonNullable<ReturnType<typeof getDbKnownHubWithKey>>;

async function sendToHub(hub: KnownHubWithKey, path: string, body: object): Promise<{ ok: boolean; error?: string }> {
  try {
    const res = await fetch(new URL(path, hub.url), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-API-Key': hub.apiKey || '' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(HUB_REQUEST_TIMEOUT_MS),
    });
    if (res.ok) return { ok: true };
    const detail = await res.json().catch(() => ({}));
    const error = `${hub.name}: ${detail.error || `HTTP ${res.status}`}`;
    console.error(`[Multiroom] ${path} naar ${hub.name} mislukt:`, error);
    return { ok: false, error };
  } catch (e: any) {
    const error = `${hub.name}: niet bereikbaar (${e?.message || e})`;
    console.error(`[Multiroom] ${path} naar ${hub.name} mislukt:`, error);
    return { ok: false, error };
  }
}

function describeState() {
  const s = getMultiroomState();
  const names = new Map(getDbKnownHubs().map((h: any) => [h.id, h.name]));
  return { ...s, members: s.memberHubIds.map((id) => ({ id, name: names.get(id) ?? id })) };
}

router.get('/api/multiroom', (req, res) => {
  res.json({ success: true, ...describeState() });
});

type Reply = { status: number; body: object };
const reply = (status: number, body: object): Reply => ({ status, body });

/** Makes this hub lead exactly `wanted` (known_hubs ids); [] dissolves the group. */
async function applyGroup(wanted: string[], protocol: string): Promise<Reply> {
  const current = getMultiroomState();
  if (current.role === 'follower') {
    return reply(409, { error: `Deze hub speelt mee met ${current.leaderUrl} — maak hem daar eerst los.` });
  }

  const hubs: KnownHubWithKey[] = [];
  for (const id of wanted) {
    const hub = getDbKnownHubWithKey(id);
    if (!hub) return reply(404, { error: `Onbekende hub: ${id}` });
    if (!hub.apiKey) return reply(400, { error: `Geen API-sleutel ingesteld voor ${hub.name}` });
    hubs.push(hub);
  }

  const errors: string[] = [];
  for (const id of current.memberHubIds.filter((id) => !wanted.includes(id))) {
    const hub = getDbKnownHubWithKey(id);
    const result = hub ? await sendToHub(hub, '/api/multiroom/unfollow', {}) : { ok: false, error: `${id}: verwijderd` };
    if (!result.ok && result.error) errors.push(result.error);
  }

  if (hubs.length === 0) {
    await resetToSolo();
    return reply(200, { success: true, errors, ...describeState() });
  }

  try {
    await becomeLeader();
  } catch (e: any) {
    return reply(500, { error: e.message });
  }

  const joined = current.memberHubIds.filter((id) => wanted.includes(id));
  const newHubs = hubs.filter((h) => !joined.includes(h.id));
  const results = await Promise.all(
    newHubs.map((h) => sendToHub(h, '/api/multiroom/follow', { leaderPort: PORT, leaderProtocol: protocol })),
  );
  newHubs.forEach((h, i) => (results[i].ok ? joined.push(h.id) : errors.push(results[i].error!)));
  setMemberHubIds(joined);

  if (joined.length === 0) {
    await resetToSolo();
    return reply(502, { error: 'Geen enkele hub kon meedoen', errors });
  }
  return reply(200, { success: true, errors, ...describeState() });
}

// Body: { hubIds: string[] } — the full desired member list. [] dissolves the group.
router.post('/api/multiroom/group', requireAudioPermission('audio:control'), async (req, res) => {
  const hubIds: unknown = req.body?.hubIds;
  if (!Array.isArray(hubIds) || !hubIds.every((id) => typeof id === 'string')) {
    return res.status(400).json({ error: 'hubIds moet een lijst met hub-id\'s zijn' });
  }
  const r = await applyGroup([...new Set(hubIds as string[])], req.protocol);
  res.status(r.status).json(r.body);
});

// --- Follower display: mirror the leader's now-playing ---------------------
// A follower plays nothing itself, so its own playbackState stays empty and
// its kiosk/web UI would show nothing while the music is audible. While
// following, poll the leader's /api/status and copy the visible part into
// our playbackState + the usual WebSocket events; every screen then just
// works. The tick loop in state.ts advances positionMs in between polls.
// The poll stops itself as soon as we're no longer a follower.
// ponytail: transport buttons on the follower still act locally (no-op);
// forward them to the leader if that turns out to be wanted.
const MIRROR_INTERVAL_MS = 2_000;
let mirrorTimer: NodeJS.Timeout | null = null;
let mirroredTrackKey = '';

function stopMirror() {
  if (!mirrorTimer) return;
  clearInterval(mirrorTimer);
  mirrorTimer = null;
  mirroredTrackKey = '';
  clearSpotifyToStandby();
}

async function mirrorTick(leaderUrl: string, leaderName: string) {
  const { role, leaderUrl: current } = getMultiroomState();
  if (role !== 'follower' || current !== leaderUrl) return stopMirror();
  try {
    const res = await fetch(new URL('/api/status', leaderUrl), { signal: AbortSignal.timeout(MIRROR_INTERVAL_MS) });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const leader = (await res.json()).playback;
    if (!mirrorTimer || !leader) return; // stopped while we waited
    const track = leader.currentTrack || null;
    const key = track ? `${track.title}|${track.artist}|${track.coverUrl}` : '';
    if (key !== mirroredTrackKey) {
      mirroredTrackKey = key;
      playbackState.currentTrack = track;
      playbackState.queue = [];
      broadcastWebSocket({
        event: 'track_change',
        timestamp: Date.now(),
        data: { track, queue: [], isLiveSpotify: false, spotifyConnected: !!leader.spotifyConnected },
      });
    }
    // The screens only show a Spotify track while spotifyConnected is true —
    // here Spotify lives on the leader, so take its word for it.
    playbackState.spotifyConnected = !!leader.spotifyConnected;
    // The kiosk/cast screen has its own standby flag that only a real
    // "playback started" event clears — do the same here, or the screen
    // keeps showing the clock while the music plays. maybeAutoCast once per
    // start (it may (re)cast to a Nest Hub); after that just keep it awake.
    if (leader.isPlaying && !playbackState.isPlaying) maybeAutoCast();
    else if (leader.isPlaying) {
      cancelPendingAutoStopCast();
      exitCastStandby();
    }
    playbackState.isPlaying = !!leader.isPlaying;
    playbackState.positionMs = leader.positionMs || 0;
    playbackState.durationMs = leader.durationMs || 0;
    playbackState.activeProfileName = `Speelt mee met ${leaderName}`;
    broadcastWebSocket({
      event: 'playback_state',
      timestamp: Date.now(),
      data: {
        isPlaying: playbackState.isPlaying,
        positionMs: playbackState.positionMs,
        durationMs: playbackState.durationMs,
        activeProfileName: playbackState.activeProfileName,
        spotifyConnected: playbackState.spotifyConnected,
      },
    });
  } catch (e: any) {
    console.error(`[Multiroom] Status van leider ${leaderUrl} spiegelen mislukt:`, e?.message || e);
  }
}

let refreshMirror: () => void = () => {};

async function startMirror(leaderUrl: string, leaderHost: string) {
  if (mirrorTimer) clearInterval(mirrorTimer);
  mirroredTrackKey = '';
  const known = await findHubByAddress(getDbKnownHubs(), [leaderHost], resolveAll).catch(() => null);
  const name = known?.name || leaderUrl;
  refreshMirror = () => void mirrorTick(leaderUrl, name);
  mirrorTimer = setInterval(refreshMirror, MIRROR_INTERVAL_MS);
  refreshMirror();
}

// --- Follower transport: forward to the leader -----------------------------
// While following, play/pause/next/... on this hub mean "the music we hear",
// which lives on the leader — so pass them on with our key for it. Volume and
// mute are deliberately NOT forwarded: those stay per room.
// Mounted in server.ts *before* the playback router; a no-op when not a follower.
const FORWARDED_TRANSPORT = /^\/api\/playback\/(play|pause|toggle|seek|next|previous|shuffle|repeat)$/;

// The caller's own rights are checked first (audio:control): the forward
// goes out with *our* key for the leader, so a weaker key here must not
// borrow those rights (security review 2026-12-12).
const requireControl = requireAudioPermission('audio:control');

export const forwardTransportToLeader: express.RequestHandler = (req, res, next) => {
  const { role, leaderUrl } = getMultiroomState();
  if (req.method !== 'POST' || role !== 'follower' || !leaderUrl || !FORWARDED_TRANSPORT.test(req.path)) return next();
  requireControl(req, res, () => void forwardToLeader(req, res, leaderUrl));
};

async function forwardToLeader(req: express.Request, res: express.Response, leaderUrl: string) {
  try {
    const leader = await leaderHub(leaderUrl);
    if (!leader?.apiKey) {
      const error = `Bediening gaat naar de leider (${leaderUrl}), maar die staat niet met API-sleutel in de lijst met hubs.`;
      console.error(`[Multiroom] ${error}`);
      return res.status(409).json({ error });
    }
    const upstream = await fetch(new URL(req.path, leader.url), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-API-Key': leader.apiKey },
      body: JSON.stringify(req.body ?? {}),
      signal: AbortSignal.timeout(10_000),
    });
    const body = await upstream.json().catch(() => ({}));
    if (!upstream.ok) console.error(`[Multiroom] ${req.path} naar ${leader.name} mislukt: HTTP ${upstream.status}`, body);
    refreshMirror(); // show the result now instead of on the next 2 s poll
    res.status(upstream.status).json(body);
  } catch (e: any) {
    console.error(`[Multiroom] ${req.path} doorsturen naar leider mislukt:`, e?.message || e);
    res.status(502).json({ error: `Leider niet bereikbaar: ${e?.message || e}` });
  }
}

// Called by the leader. Its address comes from the connection itself, so the
// leader never needs to know (or guess) its own LAN address.
router.post('/api/multiroom/follow', requireAudioPermission('audio:control'), async (req, res) => {
  const port = Number(req.body?.leaderPort);
  const protocol = req.body?.leaderProtocol;
  if (!Number.isInteger(port) || port < 1 || port > 65535 || (protocol !== 'http' && protocol !== 'https')) {
    return res.status(400).json({ error: 'leaderPort/leaderProtocol ongeldig' });
  }
  if (getMultiroomState().role === 'leader') {
    return res.status(409).json({ error: 'Deze hub is zelf leider van een groep' });
  }
  let host: string;
  try {
    host = normalizeHost(req.socket.remoteAddress);
  } catch (e: any) {
    return res.status(400).json({ error: e.message });
  }
  const leaderUrl = `${protocol}://${host.includes(':') ? `[${host}]` : host}:${port}`;

  // Local playback has to let go of ALSA before snapclient grabs it.
  stopLocal();
  clearSpotifyToStandby();
  try {
    await becomeFollower(host, leaderUrl);
  } catch (e: any) {
    return res.status(500).json({ error: e.message });
  }
  void startMirror(leaderUrl, host);
  res.json({ success: true, ...describeState() });
});

router.post('/api/multiroom/unfollow', requireAudioPermission('audio:control'), async (req, res) => {
  if (getMultiroomState().role === 'follower') await resetToSolo();
  res.json({ success: true, ...describeState() });
});

// --- Joining from the follower's side ("tap into" another hub) -------------
// The follower asks; the leader decides, via the same applyGroup as its own
// toggles, so the leader's member list is always the single source of truth.

const resolveAll = (host: string) => dns.lookup(host, { all: true }).then((a) => a.map((x) => x.address));
const PEER_TIMEOUT_MS = 3_000;

/**
 * The known hub on the other end of this request, or null. Matches the
 * connection's address plus the addresses the caller lists about itself
 * (body.addresses) — trusting those is fine, the request already passed
 * the API-key check.
 */
async function requestingHub(req: express.Request) {
  const candidates = [req.socket.remoteAddress, ...(Array.isArray(req.body?.addresses) ? req.body.addresses.slice(0, 16) : [])];
  const addresses = candidates.flatMap((a) => {
    try {
      return [normalizeHost(typeof a === 'string' ? a : undefined)];
    } catch {
      return [];
    }
  });
  const hub = await findHubByAddress(getDbKnownHubs(), addresses, resolveAll);
  if (!hub) console.error('[Multiroom] Aanvrager niet herkend, adressen:', addresses.join(', '));
  return hub;
}

// What every keyed hub is playing right now, fetched server-side (no CORS,
// and the browser never needs the other hub's key).
router.get('/api/multiroom/peers', async (req, res) => {
  const hubs = getDbKnownHubs().filter((h: any) => h.hasApiKey);
  const peers = await Promise.all(
    hubs.map(async (h: any) => {
      try {
        const get = (path: string) =>
          fetch(new URL(path, h.url), { signal: AbortSignal.timeout(PEER_TIMEOUT_MS) }).then((r) => {
            if (!r.ok) throw new Error(`HTTP ${r.status}`);
            return r.json();
          });
        const [status, multiroom] = await Promise.all([get('/api/status'), get('/api/multiroom')]);
        const track = status.playback?.currentTrack;
        return {
          id: h.id,
          name: h.name,
          reachable: true,
          isPlaying: !!status.playback?.isPlaying,
          role: multiroom.role,
          track: track ? { title: track.title, artist: track.artist, coverUrl: track.coverUrl } : null,
        };
      } catch (e: any) {
        console.error(`[Multiroom] Status van ${h.name} ophalen mislukt:`, e?.message || e);
        return { id: h.id, name: h.name, reachable: false, isPlaying: false, role: null, track: null };
      }
    }),
  );
  res.json({ success: true, peers });
});

// Browser -> this hub: "play along with hub X". Body: { hubId }
router.post('/api/multiroom/join', requireAudioPermission('audio:control'), async (req, res) => {
  const hub = typeof req.body?.hubId === 'string' ? getDbKnownHubWithKey(req.body.hubId) : null;
  if (!hub) return res.status(404).json({ error: 'Onbekende hub' });
  if (!hub.apiKey) return res.status(400).json({ error: `Geen API-sleutel ingesteld voor ${hub.name}` });
  if (getMultiroomState().memberHubIds.length > 0) {
    return res.status(409).json({ error: 'Deze hub leidt zelf een groep — hef die eerst op.' });
  }
  const result = await sendToHub(hub, '/api/multiroom/join-request', { addresses: ownAddresses() });
  if (!result.ok) return res.status(502).json({ error: result.error });
  res.json({ success: true, ...describeState() });
});

// Browser -> this hub: "stop playing along". Asks the leader to drop us; if
// the leader can't be reached, goes solo anyway so nobody is ever stuck.
/** Follower: the known hub (with key) we're following, or null. */
async function leaderHub(leaderUrl: string) {
  const address = new URL(leaderUrl).hostname.replace(/^\[|\]$/g, '');
  const known = await findHubByAddress(getDbKnownHubs(), [address], resolveAll);
  return known ? getDbKnownHubWithKey(known.id) : null;
}

router.post('/api/multiroom/leave', requireAudioPermission('audio:control'), async (req, res) => {
  const { role, leaderUrl } = getMultiroomState();
  if (role !== 'follower' || !leaderUrl) return res.json({ success: true, ...describeState() });
  const leader = await leaderHub(leaderUrl);
  const errors: string[] = [];
  if (leader?.apiKey) {
    const result = await sendToHub(leader, '/api/multiroom/leave-request', { addresses: ownAddresses() });
    if (!result.ok && result.error) errors.push(result.error);
  } else {
    errors.push(`Leider ${leaderUrl} staat niet (met API-sleutel) in de lijst met hubs`);
  }
  if (getMultiroomState().role === 'follower') await resetToSolo(); // leader didn't unfollow us
  res.json({ success: true, errors, ...describeState() });
});

// Hub -> leader (this hub): add / drop the calling hub.
router.post('/api/multiroom/join-request', requireAudioPermission('audio:control'), async (req, res) => {
  const hub = await requestingHub(req);
  if (!hub) return res.status(403).json({ error: 'Kent de aanvragende hub niet (op geen van zijn adressen) — voeg hem op deze hub toe bij Andere HSS-hubs, met API-sleutel.' });
  const { memberHubIds } = getMultiroomState();
  // Drop it first so applyGroup sends a fresh follow even if we still list
  // it — a follower that restarted is solo again while we'd think it joined.
  setMemberHubIds(memberHubIds.filter((id) => id !== hub.id));
  const r = await applyGroup([...new Set([...memberHubIds, hub.id])], req.protocol);
  res.status(r.status).json(r.body);
});

router.post('/api/multiroom/leave-request', requireAudioPermission('audio:control'), async (req, res) => {
  const hub = await requestingHub(req);
  if (!hub) return res.status(403).json({ error: 'Onbekende aanvrager' });
  const { role, memberHubIds } = getMultiroomState();
  if (role !== 'leader' || !memberHubIds.includes(hub.id)) return res.json({ success: true, ...describeState() });
  const r = await applyGroup(memberHubIds.filter((id) => id !== hub.id), req.protocol);
  res.status(r.status).json(r.body);
});

export default router;
