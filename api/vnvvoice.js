import Redis from 'ioredis';

const redis = new Redis(process.env.REDIS_URL);
const USERS_KEY = 'vnv_users';
const POD_KEY   = 'vnv_voice_pod';   // JSON {id, gpu, price, created} of the current voice pod (or none)
const RVC_URL_KEY = 'vnv_rvc_url';    // shared voice-server URL the app reads via /api/admin get_rvc_url

// vnvvoice: ON-DEMAND cloud voice engine (w-okada + rvc-server) on Runpod.
//
// Fully on-demand: zero pods when idle. The first streamer triggers a fresh pod that mounts the
// voice volume and auto-runs /workspace/boot.sh (w-okada :18000 + rvc-server :8765). The app shows
// a "warming up" screen until the engine answers, then streams. The pod is kept alive only while
// streaming: Runpod stops it at its stopAt time, pushed to IDLE_S from now on wake/beat/stop, so if
// the browser or network dies the pod still stops itself. A stopped/dead pod is reaped (terminated)
// on the next wake and a fresh one is created — stopped pods can't reliably restart (GPU taken).
//
//   wake   -> ensure a pod exists + engine ready; create one if none      { state, url? }
//   status -> look only, never creates or extends                         { state, url? }
//   beat   -> still streaming, keep the pod alive                         { ok }
//   stop   -> streaming ended, start the idle countdown                   { ok }
// state: ready | warming | no_gpu | off
const env = (k) => (process.env[k] || '').trim();
const KEY    = () => env('VNVVOICE_RUNPOD_KEY') || env('RUNPOD_API_KEY');   // mavtechhub full key
const VOLUME = () => env('VNVVOICE_VOLUME') || 'mnj6cahfs6';
const DC     = () => env('VNVVOICE_DC') || 'EUR-IS-1';
const IMAGE  = () => env('VNVVOICE_IMAGE') || 'runpod/pytorch:0.7.0-cu1241-torch241-ubuntu2204';
const API    = () => env('VNVVOICE_RUNPOD_API') || 'https://api.runpod.io';
const IDLE_S = Number(env('VNVVOICE_IDLE_SECONDS')) || 600;   // stop after 10 min with no heartbeat
const BOOT_S = Number(env('VNVVOICE_BOOT_SECONDS')) || 1200;  // safety cap: stop even a stuck boot
// GPU preference, cheapest-first; tried in order, falls through on no capacity.
// MUST be cards actually stocked in the volume's region (DC above) or every create fails.
// EUR-IS-1 only ever stocks L40S / A100 / RTX PRO 6000 / H100 — NOT the consumer 4090/L4/PRO4500.
const GPUS = () => (env('VNVVOICE_GPUS') ||
  'NVIDIA L40S,NVIDIA A100-SXM4-80GB,NVIDIA RTX PRO 6000 Blackwell Server Edition,NVIDIA H100 80GB HBM3')
  .split(',').map(s => s.trim()).filter(Boolean);

const proxyUrl = (id) => `https://${id}-8765.proxy.runpod.net`;
const inSeconds = (s) => new Date(Date.now() + s * 1000).toISOString();
// The pod proxy (*.proxy.runpod.net) sits behind Cloudflare, which 403s (error 1010)
// any request without a browser User-Agent. Browser calls carry one; our server-side
// health check must send one too, or it never sees the engine as ready.
const PROXY_HEADERS = { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/121.0 Safari/537.36', 'Accept': 'application/json' };

async function http(url, init, ms) {
  try {
    const r = await fetch(url, { ...init, signal: AbortSignal.timeout(ms) });
    const text = await r.text();
    try { return { status: r.status, body: JSON.parse(text) || {} }; }
    catch { return { status: r.ok ? 502 : r.status, body: {} }; }
  } catch { return { status: 0, body: {} }; }
}
// Runpod REST v2 (same base vnvmodel uses). path is appended after /v2/pods
const rp = (method, path = '', body, headers = {}, ms = 15000) =>
  http(`${API()}/v2/pods${path}`, {
    method,
    headers: { Authorization: `Bearer ${KEY()}`, 'Content-Type': 'application/json', ...headers },
    body: body && JSON.stringify(body),
  }, ms);

async function getPod() {
  const raw = await redis.get(POD_KEY);
  return raw ? JSON.parse(raw) : null;
}
async function stayOn(id, seconds) {
  for (let i = 0; i < 2; i++) {
    const r = await rp('PATCH', `/${id}`, { stopAt: inSeconds(seconds) });
    if (r.status === 200) return true;
    if (r.status !== 409) break;
  }
  return false;
}
async function reap(id) {                 // terminate a dead/stale pod and forget it
  if (id) await rp('POST', `/${id}/action`, { action: 'terminate' });
  await redis.del(POD_KEY);
  await redis.del(RVC_URL_KEY);
}

// Is the current pod running AND is the engine answering? → {state, url?}
async function look() {
  const pod = await getPod();
  if (!pod) return { state: 'off' };
  const p = await rp('GET', `/${pod.id}`);
  if (p.status === 404) return { state: 'dead' };     // pod no longer exists
  if (p.status !== 200) return { state: 'warming' };   // transient API error — don't reap a live pod
  const status = p.body.desiredStatus || p.body.status || p.body.lastStatus || '';
  if (['RUNNING', 'STARTING', 'PROVISIONING', 'CREATED'].includes(status)) {
    // pod alive — is the voice engine (rvc-server /v2 -> w-okada) up yet?
    const h = await http(`${proxyUrl(pod.id)}/v2/health`, { headers: PROXY_HEADERS }, 7000);
    if (h.status === 200 && h.body.ok) return { state: 'ready', url: proxyUrl(pod.id) };
    return { state: 'warming' };
  }
  // EXITED / TERMINATED / STOPPED — it won't be reused
  return { state: 'dead' };
}

// Create a fresh pod that auto-runs boot.sh; try GPUs cheapest-first until one has capacity.
async function create() {
  const bootArgs = JSON.stringify({ entrypoint: ['/bin/bash', '-c'], cmd: ['bash /workspace/boot.sh'] });
  let lastDetail = '';
  for (const gpu of GPUS()) {
    const body = {
      name: 'vnv-voice', cloud: 'SECURE', image: IMAGE(),
      gpu: { id: gpu, count: 1 }, dataCenterIds: [DC()],
      mounts: { network: [{ volumeId: VOLUME(), path: '/workspace' }] },
      disk: 20, ports: ['8765/http', '22/tcp'], startSsh: true,
      args: bootArgs, stopAt: inSeconds(BOOT_S),
    };
    const r = await rp('POST', '', body, { 'Idempotency-Key': `${Date.now()}-${gpu}` }, 20000);
    const id = r.body && r.body.id;
    if (id) {
      await redis.set(POD_KEY, JSON.stringify({ id, gpu, created: Date.now() }));
      return { state: 'warming', id };
    }
    lastDetail = `${r.status} ${(r.body && (r.body.detail || r.body.error)) || ''}`;
    // capacity → try the next GPU; any other error → stop and report
    if (!/free gpu|capacity|unavailable|no instances|out of/i.test(lastDetail)) break;
  }
  console.error('[vnvvoice] create failed:', lastDetail);
  return { state: 'no_gpu' };
}

export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });
  const { action, email } = req.body || {};
  try {
    if (!email) return res.status(400).json({ error: 'Missing email' });
    const raw = await redis.get(USERS_KEY);
    const user = (raw ? JSON.parse(raw) : []).find(u => u.email === email);
    if (!user || !user.active) return res.status(403).json({ error: 'no_account' });
    if (!KEY()) return res.status(503).json({ error: 'not_configured' });

    const pod = await getPod();

    if (action === 'status') {
      const now = await look();
      if (now.state === 'ready') return res.status(200).json({ state: 'ready', url: now.url });
      if (now.state === 'warming') return res.status(200).json({ state: 'warming' });
      return res.status(200).json({ state: 'off' });   // dead/off read as off; wake will (re)create
    }

    if (action === 'beat') {
      if (!pod) return res.status(200).json({ ok: false });
      return res.status(200).json({ ok: await stayOn(pod.id, IDLE_S) });
    }

    if (action === 'stop') {
      if (pod) await stayOn(pod.id, IDLE_S);   // begin the idle countdown; stopAt will stop it
      return res.status(200).json({ ok: true });
    }

    if (action !== 'wake') return res.status(400).json({ error: 'bad_action' });
    // coins required to spin a GPU
    if (!(parseFloat(await redis.get(`vnv_coins:${email}`)) > 0)) return res.status(402).json({ error: 'no_coins' });

    const now = await look();
    if (now.state === 'ready') {
      await stayOn(pod.id, IDLE_S);
      await redis.set(RVC_URL_KEY, now.url);     // point the app at the warm pod
      return res.status(200).json({ state: 'ready', url: now.url });
    }
    if (now.state === 'warming') return res.status(200).json({ state: 'warming' });
    // dead or off: reap any stale pod, then create fresh
    if (now.state === 'dead') await reap(pod && pod.id);
    const c = await create();
    return res.status(c.state === 'no_gpu' ? 200 : 200).json({ state: c.state });
  } catch (err) {
    console.error('[vnvvoice]', err && err.message);
    return res.status(500).json({ error: 'Internal server error' });
  }
}
