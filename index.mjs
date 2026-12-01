// MultiCast Sound — a SillyTavern server plugin.
//
// It gives the MultiCast TTS extension two things SillyTavern's own server does not have:
// routes to ElevenLabs' sound-effect generator and its music generator. The ElevenLabs key saved in SillyTavern
// (API Connections → the key store) is read on the server for each request and never sent to the browser.
//
// Routes (all under /api/plugins/multicast-sound, behind SillyTavern's own login and CSRF checks):
//   POST /probe → { ok, version, features, key }
//   POST /sfx   → audio bytes   body: { text, duration_seconds?, loop?, prompt_influence?, model_id? }
//   POST /music → audio bytes   body: { prompt, seconds?, instrumental?, model_id? }

import path from 'node:path';
import { pathToFileURL } from 'node:url';

const VERSION = '1.1.0';
const API = 'https://api.elevenlabs.io';
const KEY_NAME = 'api_key_elevenlabs';
const TIMEOUT_MS = 90_000;
const MAX_AT_ONCE = 3;
const MAX_TEXT = 300;
const MUSIC_TIMEOUT_MS = 300_000;
const MUSIC_MAX_PROMPT = 2000;
const MUSIC_MIN_SECONDS = 5;
const MUSIC_MAX_SECONDS = 180; // a guard for credits; the API itself allows much longer
const MUSIC_MODELS = ['music_v2_5', 'music_v2']; // tried in this order when the first is refused as a model
const LOG = '[MultiCast Sound]';

export const info = {
    id: 'multicast-sound',
    name: 'MultiCast Sound',
    description: 'Sound-effect generation for the MultiCast TTS extension (ElevenLabs, key kept on the server).',
};

let secretsModule = null;
let running = 0;
let composing = false;

/** SillyTavern's own key store. It is not a public plugin API, so several locations are tried. */
async function loadSecrets() {
    if (secretsModule) return secretsModule;
    const candidates = [
        pathToFileURL(path.join(process.cwd(), 'src', 'endpoints', 'secrets.js')).href,
        new URL('../../src/endpoints/secrets.js', import.meta.url).href,
        new URL('../src/endpoints/secrets.js', import.meta.url).href,
    ];
    for (const href of candidates) {
        try {
            const mod = await import(href);
            if (typeof mod.readSecret === 'function') {
                secretsModule = mod;
                return mod;
            }
        } catch { /* try the next place */ }
    }
    return null;
}

/** The ElevenLabs key of the user who sent this request ('' when there is none). */
async function keyFor(req) {
    const mod = await loadSecrets();
    const dirs = req?.user?.directories;
    if (!mod || !dirs) return '';
    try {
        return String(mod.readSecret(dirs, mod.SECRET_KEYS?.ELEVENLABS ?? KEY_NAME) || '');
    } catch {
        return '';
    }
}

const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

/** A short reason from an ElevenLabs error body, safe to show to the user. */
function reasonFrom(text) {
    try {
        const d = JSON.parse(text)?.detail;
        const msg = typeof d === 'string' ? d : (d?.message || d?.status || '');
        return String(msg).slice(0, 300);
    } catch {
        return String(text || '').slice(0, 300);
    }
}

async function handleProbe(req, res) {
    const mod = await loadSecrets();
    const key = await keyFor(req);
    res.json({ ok: true, version: VERSION, features: ['sfx', 'music'], store: !!mod, key: !!key });
}

async function handleSfx(req, res) {
    const body = req.body ?? {};
    const text = String(body.text ?? '').replace(/\s+/g, ' ').trim().slice(0, MAX_TEXT);
    if (!text) return res.status(400).json({ error: 'text is empty' });

    const key = await keyFor(req);
    if (!key) return res.status(400).json({ error: 'no ElevenLabs key saved in SillyTavern' });

    if (running >= MAX_AT_ONCE) return res.status(429).json({ error: 'busy, try again in a moment' });

    const request = { text };
    const seconds = Number(body.duration_seconds);
    if (Number.isFinite(seconds) && seconds > 0) request.duration_seconds = clamp(seconds, 0.5, 30);
    if (body.loop === true) request.loop = true;
    const influence = Number(body.prompt_influence);
    if (body.prompt_influence !== undefined && body.prompt_influence !== null && Number.isFinite(influence)) request.prompt_influence = clamp(influence, 0, 1);
    const model = String(body.model_id ?? '').trim();
    if (/^[a-z0-9_]{3,60}$/.test(model)) request.model_id = model;

    const abort = new AbortController();
    const timer = setTimeout(() => abort.abort(), TIMEOUT_MS);
    running++;
    try {
        const response = await fetch(`${API}/v1/sound-generation?output_format=mp3_44100_128`, {
            method: 'POST',
            headers: { 'xi-api-key': key, 'Content-Type': 'application/json' },
            body: JSON.stringify(request),
            signal: abort.signal,
        });
        if (!response.ok) {
            const reason = reasonFrom(await response.text());
            console.warn(`${LOG} sound request failed: HTTP ${response.status} ${reason}`);
            return res.status(response.status >= 400 && response.status < 600 ? response.status : 502).json({ error: reason || `HTTP ${response.status}` });
        }
        const audio = Buffer.from(await response.arrayBuffer());
        res.set('Content-Type', response.headers.get('content-type') || 'audio/mpeg');
        const cost = response.headers.get('character-cost');
        if (cost) res.set('X-Character-Cost', cost);
        res.send(audio);
    } catch (error) {
        const timedOut = error?.name === 'AbortError';
        console.warn(`${LOG} sound request ${timedOut ? 'timed out' : 'failed'}: ${error?.message ?? error}`);
        res.status(timedOut ? 504 : 502).json({ error: timedOut ? 'ElevenLabs took too long' : 'could not reach ElevenLabs' });
    } finally {
        clearTimeout(timer);
        running--;
    }
}

/** The reason and, for a refused music prompt, the wording ElevenLabs suggests instead. */
function musicErrorFrom(text) {
    try {
        const d = JSON.parse(text)?.detail;
        const reason = typeof d === 'string' ? d : String(d?.message || d?.status || '');
        const suggestion = typeof d?.data?.prompt_suggestion === 'string' ? d.data.prompt_suggestion.slice(0, MUSIC_MAX_PROMPT) : '';
        return { reason: reason.slice(0, 300), code: String(d?.status || ''), suggestion };
    } catch {
        return { reason: String(text || '').slice(0, 300), code: '', suggestion: '' };
    }
}

async function handleMusic(req, res) {
    const body = req.body ?? {};
    const prompt = String(body.prompt ?? '').replace(/[ \t]+/g, ' ').trim().slice(0, MUSIC_MAX_PROMPT);
    if (!prompt) return res.status(400).json({ error: 'prompt is empty' });

    const key = await keyFor(req);
    if (!key) return res.status(400).json({ error: 'no ElevenLabs key saved in SillyTavern' });

    if (composing) return res.status(429).json({ error: 'a piece of music is already being made' });

    const seconds = clamp(Number(body.seconds) > 0 ? Number(body.seconds) : 30, MUSIC_MIN_SECONDS, MUSIC_MAX_SECONDS);
    const asked = String(body.model_id ?? '').trim();
    const models = [...new Set([/^[a-z0-9_]{3,60}$/.test(asked) ? asked : MUSIC_MODELS[0], ...MUSIC_MODELS])];

    const abort = new AbortController();
    const timer = setTimeout(() => abort.abort(), MUSIC_TIMEOUT_MS);
    composing = true;
    try {
        let last = { status: 502, error: { reason: '', code: '', suggestion: '' } };
        for (const model of models) {
            const request = { prompt, music_length_ms: Math.round(seconds * 1000), model_id: model };
            if (body.instrumental !== false) request.force_instrumental = true;
            const response = await fetch(`${API}/v1/music`, {
                method: 'POST',
                headers: { 'xi-api-key': key, 'Content-Type': 'application/json' },
                body: JSON.stringify(request),
                signal: abort.signal,
            });
            if (response.ok) {
                const audio = Buffer.from(await response.arrayBuffer());
                res.set('Content-Type', response.headers.get('content-type') || 'audio/mpeg');
                res.set('X-Music-Model', model);
                const cost = response.headers.get('character-cost');
                if (cost) res.set('X-Character-Cost', cost);
                return res.send(audio);
            }
            last = { status: response.status, error: musicErrorFrom(await response.text()) };
            // only a refusal that is about the model itself is worth another try with the next one
            if (!/model/i.test(`${last.error.reason} ${last.error.code}`)) break;
        }
        console.warn(`${LOG} music request failed: HTTP ${last.status} ${last.error.code} ${last.error.reason}`);
        res.status(last.status >= 400 && last.status < 600 ? last.status : 502)
            .json({ error: last.error.reason || `HTTP ${last.status}`, code: last.error.code, suggestion: last.error.suggestion });
    } catch (error) {
        const timedOut = error?.name === 'AbortError';
        console.warn(`${LOG} music request ${timedOut ? 'timed out' : 'failed'}: ${error?.message ?? error}`);
        res.status(timedOut ? 504 : 502).json({ error: timedOut ? 'ElevenLabs took too long' : 'could not reach ElevenLabs' });
    } finally {
        clearTimeout(timer);
        composing = false;
    }
}

/** Never let a handler crash the server. */
const safe = (handler) => async (req, res) => {
    try {
        await handler(req, res);
    } catch (error) {
        console.error(`${LOG} unexpected error:`, error);
        if (!res.headersSent) res.status(500).json({ error: 'plugin error' });
    }
};

export async function init(router) {
    router.post('/probe', safe(handleProbe));
    router.post('/sfx', safe(handleSfx));
    router.post('/music', safe(handleMusic));
    const mod = await loadSecrets();
    console.log(`${LOG} v${VERSION} ready${mod ? '' : " — could not open SillyTavern's key store; requests will be refused"}`);
}

export async function exit() { /* nothing to clean up */ }

export default { info, init, exit };
