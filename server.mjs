// Study Goal Coach – AI server (Anthropic Claude). Node.js 22+.
// The API key lives ONLY in the server environment: ANTHROPIC_API_KEY.
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';

const key = process.env.ANTHROPIC_API_KEY;
if (!key) throw new Error('Set ANTHROPIC_API_KEY before starting the server.');
const model = process.env.CLAUDE_MODEL || 'claude-haiku-5-5';
const port = Number(process.env.PORT || 8787);
const num = (name, def) => { const v = Number(process.env[name] ?? def); if (!Number.isSafeInteger(v) || v < 1) throw new Error(name + ' must be a positive integer.'); return v; };
const perInstallDaily = num('LIMIT_PER_INSTALL_DAILY', 60);
const perIpDaily = num('LIMIT_PER_IP_DAILY', 200);
const globalDaily = num('LIMIT_GLOBAL_DAILY', 5000);
const maxParallel = num('MAX_PARALLEL', 8);

let page = null;
try { page = await readFile(new URL('./Study-Goal-Coach.html', import.meta.url), 'utf8'); } catch {}

let policy = '';
try {
  const esc = v => String(v).replace(/[&<>"]/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c]));
  policy = (await readFile(new URL('./privacy.html', import.meta.url), 'utf8'))
    .replaceAll('{{OPERATOR}}', esc(process.env.OPERATOR_NAME || 'YOUR NAME / COMPANY'))
    .replaceAll('{{ADDRESS}}', esc(process.env.OPERATOR_ADDRESS || 'YOUR ADDRESS'))
    .replaceAll('{{EMAIL}}', esc(process.env.SUPPORT_EMAIL || 'support@example.com'))
    .replaceAll('{{DATE}}', esc(process.env.POLICY_DATE || new Date().toISOString().slice(0, 10)));
} catch {}

let day = '', total = 0, active = 0;
const byInstall = new Map(), byIp = new Map();

function json(res, status, body) {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store',
    'Access-Control-Allow-Origin': '*'
  });
  res.end(JSON.stringify(body));
}
function bump(map, id, max) { const n = (map.get(id) || 0) + 1; map.set(id, n); return n <= max; }
function extractJson(text) {
  const start = text.indexOf('{'), end = text.lastIndexOf('}');
  if (start < 0 || end <= start) throw new Error('no json');
  const obj = JSON.parse(text.slice(start, end + 1));
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) throw new Error('bad json');
  return obj;
}
// Only prompts built by the app are accepted (keeps the server from being a free general chatbot).
const APP_PROMPTS = [/^You are Mike, a practical and encouraging study coach/, /^You are a study coach for students\./];

createServer(async (req, res) => {
  const path = (req.url || '').split('?')[0];
  if (req.method === 'OPTIONS') {
    res.writeHead(204, { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Methods': 'POST, GET, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type, X-Install-Id', 'Access-Control-Max-Age': '86400' });
    return res.end();
  }
  if (req.method === 'GET' && path === '/health') return json(res, 200, { ok: true });
  if (req.method === 'GET' && policy && path === '/privacy') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    return res.end(policy);
  }
  if (req.method === 'GET' && page && (path === '/' || path === '/Study-Goal-Coach.html')) {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    return res.end(page);
  }
  if (req.method !== 'POST' || path !== '/api/analyze') return json(res, 404, { error: 'Not found.' });
  if (!(req.headers['content-type'] || '').startsWith('application/json')) return json(res, 415, { error: 'Expected JSON.' });

  const install = String(req.headers['x-install-id'] || '');
  if (!/^[A-Za-z0-9-]{16,64}$/.test(install)) return json(res, 400, { error: 'Invalid app install.' });
  const ip = String(req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim();

  let payload;
  try {
    const chunks = []; let size = 0;
    for await (const c of req) { size += c.length; if (size > 110000) return json(res, 413, { error: 'The text is too long.' }); chunks.push(c); }
    payload = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch { return json(res, 400, { error: 'Invalid request.' }); }
  const prompt = payload?.prompt;
  if (typeof prompt !== 'string' || !prompt.trim() || prompt.length > 30000) return json(res, 400, { error: 'Enter some study text first.' });
  if (!APP_PROMPTS.some(r => r.test(prompt))) return json(res, 400, { error: 'Unsupported request.' });

  const today = new Date().toISOString().slice(0, 10);
  if (day !== today) { day = today; total = 0; byInstall.clear(); byIp.clear(); }
  if (total >= globalDaily) return json(res, 429, { error: 'The AI has reached its daily limit. Please try again tomorrow.' });
  if (!bump(byInstall, install, perInstallDaily) || !bump(byIp, ip, perIpDaily)) return json(res, 429, { error: 'You have reached today’s AI limit. Try again tomorrow.' });
  if (active >= maxParallel) return json(res, 429, { error: 'The AI is busy right now. Try again in a moment.' });
  total++; active++;
  try {
    const upstream = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: { 'x-api-key': key, 'anthropic-version': '2023-06-01', 'content-type': 'application/json' },
      body: JSON.stringify({ model, max_tokens: 9000, messages: [{ role: 'user', content: prompt }] }),
      signal: AbortSignal.timeout(55000)
    });
    if (!upstream.ok) {
      console.error('Anthropic error', upstream.status, (await upstream.text()).slice(0, 300));
      return json(res, 502, { error: upstream.status === 429 ? 'The AI is busy. Try again in a moment.' : 'The AI could not complete the request. Please try again.' });
    }
    const data = await upstream.json();
    const text = (data.content || []).filter(b => b.type === 'text').map(b => b.text).join('');
    if (data.stop_reason === 'max_tokens') return json(res, 502, { error: 'The answer was too long. Try with less text.' });
    return json(res, 200, extractJson(text));
  } catch (e) {
    console.error('Request failed', e?.message);
    return json(res, 502, { error: 'The AI request failed or timed out. You can save your notes offline.' });
  } finally { active--; }
}).listen(port, process.env.HOST || '0.0.0.0', () => console.log('Study Goal Coach AI server on port ' + port + ' (model ' + model + ')'));
