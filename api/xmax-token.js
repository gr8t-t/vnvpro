import Redis from 'ioredis';

const redis = new Redis(process.env.REDIS_URL);
const USERS_KEY = 'vnv_users';

// Mints a short-lived Xmax temporary key (tk-) from the permanent key (uk-),
// so the browser never sees the permanent key. Gated on an active account,
// same as /api/get-key and /api/fal-token.
export default async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  if (req.method === 'OPTIONS') return res.status(200).end();
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });

  const { email } = req.body || {};
  if (!email) return res.status(400).json({ error: 'Missing email' });

  try {
    const raw = await redis.get(USERS_KEY);
    const users = raw ? JSON.parse(raw) : [];
    const user = users.find(u => u.email === email);
    if (!user || !user.active) {
      return res.status(403).json({ error: 'Account not found or inactive' });
    }

    const uk = process.env.XMAX_API_KEY;
    if (!uk) return res.status(500).json({ error: 'XMAX_API_KEY not configured' });

    // One active realtime session per token; cap points per session (vnvpro's own
    // coin drain is the real balance guard and stops the stream when coins hit 0).
    const r = await fetch('https://api.xmax.ai/open/api/v1/temporary-api-key', {
      method: 'POST',
      headers: { 'X-Api-Key': uk, 'Content-Type': 'application/json' },
      body: JSON.stringify({ expireSeconds: 3600, pointsLimit: 100000, temporaryApiKeySessionLimit: 1 }),
    });
    const j = await r.json().catch(() => ({}));
    if (!r.ok || !j || j.success === false || !(j.data && j.data.temporaryApiKey)) {
      console.error('[xmax-token] mint failed', r.status, JSON.stringify(j).slice(0, 200));
      return res.status(502).json({ error: 'Could not mint Xmax token', status: r.status, detail: (j && (j.message || j.msg)) || null });
    }

    res.setHeader('Cache-Control', 'no-store');
    return res.status(200).json({
      temporaryApiKey: j.data.temporaryApiKey,
      expireTimestamp: j.data.expireTimestamp || null,
    });
  } catch (err) {
    console.error('[xmax-token]', err);
    return res.status(500).json({ error: 'Internal server error' });
  }
}
