// MultiCast Sound — a SillyTavern server plugin.
//
// It gives the MultiCast TTS extension things SillyTavern's own server does not have: routes to ElevenLabs'
// sound-effect generator, its music generator and its stem separation, and a route to a singing voice
// conversion Space on Hugging Face. The keys saved in SillyTavern (API Connections → the key store) are read
// on the server for each request and never sent to the browser.
//
// Routes (all under /api/plugins/multicast-sound, behind SillyTavern's own login and CSRF checks):
//   POST /probe → { ok, version, features, key }
//   POST /sfx   → audio bytes   body: { text, duration_seconds?, loop?, prompt_influence?, model_id? }
//   POST /music → audio bytes   body: { prompt, seconds?, instrumental?, model_id? }
//   POST /stems → { vocals, instrumental } (base64)   body: { audio (base64), mime? }
//   POST /sing  → audio bytes (wav)   body: { vocal (base64), sample (base64), pitch?, steps?, space? }

import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { inflateRawSync } from 'node:zlib';

const VERSION = '1.2.0';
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
const STEMS_TIMEOUT_MS = 300_000;
const STEMS_MAX_BYTES = 30 * 1024 * 1024;
const HF_KEY_NAME = 'api_key_huggingface';
const SING_SPACE = 'Plachta/Seed-VC'; // owner/name of the Space asked when the request names none
const SING_TIMEOUT_MS = 600_000;
const SING_MAX_VOCAL_BYTES = 40 * 1024 * 1024;
const SING_MAX_SAMPLE_BYTES = 12 * 1024 * 1024;
const SING_PITCHES = [-24, -12, 0, 12, 24]; // whole octaves only: anything else leaves the key of the backing track
const LOG = '[MultiCast Sound]';

export const info = {
    id: 'multicast-sound',
    name: 'MultiCast Sound',
    description: 'Sound-effect generation for the MultiCast TTS extension (ElevenLabs, key kept on the server).',
};

let secretsModule = null;
let running = 0;
let composing = false;
let splitting = false;
let singing = false;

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

/** The Hugging Face token of the user who sent this request ('' when there is none). */
async function hfKeyFor(req) {
    const mod = await loadSecrets();
    const dirs = req?.user?.directories;
    if (!mod || !dirs) return '';
    try {
        return String(mod.readSecret(dirs, mod.SECRET_KEYS?.HUGGINGFACE ?? HF_KEY_NAME) || '');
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
    res.json({ ok: true, version: VERSION, features: ['sfx', 'music', 'stems', 'sing'], store: !!mod, key: !!key, hf: !!(await hfKeyFor(req)) });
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

/** Bytes from a base64 field of the request ('' and anything that is not base64 → null). */
function bytesFrom(value, maxBytes) {
    const text = String(value ?? '').replace(/^data:[^,]*,/, '');
    if (!text || text.length > Math.ceil(maxBytes / 3) * 4 + 4) return null;
    if (!/^[A-Za-z0-9+/=\s]+$/.test(text)) return null;
    const buf = Buffer.from(text, 'base64');
    return buf.length ? buf : null;
}

/** The files of a ZIP archive: [{ name, data }]. Stored and deflated entries only, which is all a plain archive has. */
function unzip(buf) {
    let end = -1;
    for (let i = buf.length - 22; i >= Math.max(0, buf.length - 22 - 65535); i--) {
        if (buf.readUInt32LE(i) === 0x06054b50) { end = i; break; }
    }
    if (end < 0) throw new Error('not a zip archive');
    const count = buf.readUInt16LE(end + 10);
    let at = buf.readUInt32LE(end + 16);
    const files = [];
    for (let n = 0; n < count; n++) {
        if (at + 46 > buf.length || buf.readUInt32LE(at) !== 0x02014b50) throw new Error('broken zip archive');
        const method = buf.readUInt16LE(at + 10);
        const size = buf.readUInt32LE(at + 20);
        const nameLen = buf.readUInt16LE(at + 28);
        const extraLen = buf.readUInt16LE(at + 30);
        const commentLen = buf.readUInt16LE(at + 32);
        const local = buf.readUInt32LE(at + 42);
        const name = buf.toString('utf8', at + 46, at + 46 + nameLen);
        at += 46 + nameLen + extraLen + commentLen;
        if (name.endsWith('/')) continue;
        if (local + 30 > buf.length || buf.readUInt32LE(local) !== 0x04034b50) throw new Error('broken zip archive');
        const start = local + 30 + buf.readUInt16LE(local + 26) + buf.readUInt16LE(local + 28);
        const raw = buf.subarray(start, start + size);
        if (method === 0) files.push({ name, data: Buffer.from(raw) });
        else if (method === 8) files.push({ name, data: inflateRawSync(raw) });
        else throw new Error(`zip method ${method} is not supported`);
    }
    return files;
}

async function handleStems(req, res) {
    const body = req.body ?? {};
    const audio = bytesFrom(body.audio, STEMS_MAX_BYTES);
    if (!audio) return res.status(400).json({ error: 'audio is missing or too large' });

    const key = await keyFor(req);
    if (!key) return res.status(400).json({ error: 'no ElevenLabs key saved in SillyTavern' });

    if (splitting) return res.status(429).json({ error: 'a song is already being separated' });

    const mime = /^audio\/[a-z0-9.+-]{1,40}$/i.test(String(body.mime ?? '')) ? String(body.mime) : 'audio/mpeg';
    const form = new FormData();
    form.append('file', new Blob([audio], { type: mime }), /wav/i.test(mime) ? 'song.wav' : 'song.mp3');
    form.append('stem_variation_id', 'two_stems_v1'); // vocals + instrumental; the default splits into six and costs more

    const abort = new AbortController();
    const timer = setTimeout(() => abort.abort(), STEMS_TIMEOUT_MS);
    splitting = true;
    try {
        const response = await fetch(`${API}/v1/music/stem-separation?output_format=mp3_44100_128`, {
            method: 'POST',
            headers: { 'xi-api-key': key },
            body: form,
            signal: abort.signal,
        });
        if (!response.ok) {
            const reason = reasonFrom(await response.text());
            console.warn(`${LOG} stem request failed: HTTP ${response.status} ${reason}`);
            return res.status(response.status >= 400 && response.status < 600 ? response.status : 502).json({ error: reason || `HTTP ${response.status}` });
        }
        const files = unzip(Buffer.from(await response.arrayBuffer())).filter(f => /\.(mp3|wav|m4a|ogg|flac)$/i.test(f.name));
        const vocals = files.find(f => /vocal|voice/i.test(f.name));
        const instrumental = files.find(f => f !== vocals && /instr|music|backing|accomp|no[_ -]?vocal/i.test(f.name)) ?? files.find(f => f !== vocals);
        if (!vocals || !instrumental) {
            console.warn(`${LOG} stem archive had: ${files.map(f => f.name).join(', ') || 'nothing'}`);
            return res.status(502).json({ error: 'the separated files were not as expected' });
        }
        const cost = response.headers.get('character-cost');
        res.json({
            vocals: vocals.data.toString('base64'),
            instrumental: instrumental.data.toString('base64'),
            mime: /\.wav$/i.test(vocals.name) ? 'audio/wav' : 'audio/mpeg',
            cost: cost ? Number(cost) : null,
        });
    } catch (error) {
        const timedOut = error?.name === 'AbortError';
        console.warn(`${LOG} stem request ${timedOut ? 'timed out' : 'failed'}: ${error?.message ?? error}`);
        res.status(timedOut ? 504 : 502).json({ error: timedOut ? 'ElevenLabs took too long' : 'could not separate the song' });
    } finally {
        clearTimeout(timer);
        splitting = false;
    }
}

/** "owner/name" → the Space's own address. Only ever a *.hf.space host, so the token cannot be sent anywhere else. */
function spaceBase(space) {
    const id = String(space ?? '').trim() || SING_SPACE;
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,95}\/[A-Za-z0-9][A-Za-z0-9._-]{0,95}$/.test(id)) return '';
    const host = id.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
    return /^[a-z0-9-]{3,200}$/.test(host) ? `https://${host}.hf.space` : '';
}

/** The Space's endpoint that converts singing: the one with a pitch setting and an F0 switch among its inputs. */
async function findSingEndpoint(base, headers, signal) {
    const response = await fetch(`${base}/gradio_api/info`, { headers, signal });
    if (!response.ok) throw Object.assign(new Error(`the Space did not answer (HTTP ${response.status})`), { status: response.status });
    const named = (await response.json())?.named_endpoints ?? {};
    for (const [name, spec] of Object.entries(named)) {
        const labels = (spec?.parameters ?? []).map(p => String(p?.label ?? p?.parameter_name ?? ''));
        if (labels.length === 8 && labels.some(l => /f0/i.test(l)) && labels.some(l => /pitch/i.test(l))) return name.replace(/^\/+/, '');
    }
    throw new Error('this Space has no singing conversion of the expected shape');
}

async function uploadToSpace(base, headers, signal, buf, name, type) {
    const form = new FormData();
    form.append('files', new Blob([buf], { type }), name);
    const response = await fetch(`${base}/gradio_api/upload`, { method: 'POST', headers, body: form, signal });
    if (!response.ok) throw Object.assign(new Error(`upload refused (HTTP ${response.status})`), { status: response.status });
    const paths = await response.json();
    if (!Array.isArray(paths) || typeof paths[0] !== 'string') throw new Error('upload gave no file path');
    return { path: paths[0], orig_name: name, meta: { _type: 'gradio.FileData' } };
}

/** Read the event stream of a queued call until it completes; returns the data of the last event. */
async function waitForSpace(response) {
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let pending = '';
    let event = '';
    for (;;) {
        const { value, done } = await reader.read();
        pending += decoder.decode(value ?? new Uint8Array(), { stream: !done });
        let cut;
        while ((cut = pending.indexOf('\n')) >= 0) {
            const line = pending.slice(0, cut).replace(/\r$/, '');
            pending = pending.slice(cut + 1);
            if (line.startsWith('event:')) event = line.slice(6).trim();
            else if (line.startsWith('data:')) {
                const data = line.slice(5).trim();
                if (event === 'complete') { try { await reader.cancel(); } catch { /* already closed */ } return JSON.parse(data); }
                if (event === 'error') {
                    let reason = '';
                    try { const d = JSON.parse(data); reason = String(d?.error ?? d?.message ?? d?.title ?? d ?? ''); } catch { reason = data; }
                    throw new Error(reason && reason !== 'null' ? reason.slice(0, 300) : 'the Space reported an error');
                }
            }
        }
        if (done) throw new Error('the Space closed the connection before finishing');
    }
}

async function handleSing(req, res) {
    const body = req.body ?? {};
    const vocal = bytesFrom(body.vocal, SING_MAX_VOCAL_BYTES);
    const sample = bytesFrom(body.sample, SING_MAX_SAMPLE_BYTES);
    if (!vocal || !sample) return res.status(400).json({ error: 'vocal or voice sample is missing or too large' });

    const base = spaceBase(body.space);
    if (!base) return res.status(400).json({ error: 'the Space must be written as owner/name' });

    // with no key saved the request goes without one: Hugging Face then counts it against a small shared allowance
    const token = await hfKeyFor(req);

    if (singing) return res.status(429).json({ error: 'a song is already being converted' });

    const pitch = SING_PITCHES.includes(Number(body.pitch)) ? Number(body.pitch) : 0;
    const steps = clamp(Math.round(Number(body.steps)) || 30, 10, 60);
    const type = (buf) => (buf.subarray(0, 4).toString('latin1') === 'RIFF' ? ['wav', 'audio/wav'] : ['mp3', 'audio/mpeg']);

    const headers = token ? { Authorization: `Bearer ${token}` } : {};
    const abort = new AbortController();
    const timer = setTimeout(() => abort.abort(), SING_TIMEOUT_MS);
    singing = true;
    try {
        const endpoint = await findSingEndpoint(base, headers, abort.signal);
        const [vExt, vType] = type(vocal);
        const [sExt, sType] = type(sample);
        const source = await uploadToSpace(base, headers, abort.signal, vocal, `vocal.${vExt}`, vType);
        const reference = await uploadToSpace(base, headers, abort.signal, sample, `voice.${sExt}`, sType);
        // source, reference, diffusion steps, length, cfg rate, f0 model (singing), auto f0 (off: keeps the song's key), pitch
        const data = [source, reference, steps, 1.0, 0.7, true, false, pitch];
        const queued = await fetch(`${base}/gradio_api/call/${endpoint}`, {
            method: 'POST',
            headers: { ...headers, 'Content-Type': 'application/json' },
            body: JSON.stringify({ data }),
            signal: abort.signal,
        });
        if (!queued.ok) throw Object.assign(new Error(reasonFrom(await queued.text()) || `the Space refused the request (HTTP ${queued.status})`), { status: queued.status });
        const id = (await queued.json())?.event_id;
        if (!id) throw new Error('the Space gave no job id');
        const stream = await fetch(`${base}/gradio_api/call/${endpoint}/${encodeURIComponent(id)}`, { headers, signal: abort.signal });
        if (!stream.ok || !stream.body) throw Object.assign(new Error(`the Space gave no result (HTTP ${stream.status})`), { status: stream.status });
        const out = await waitForSpace(stream);
        // two outputs: a preview stream, then the finished file — only the finished one is wanted
        const full = Array.isArray(out) ? out[out.length - 1] : null;
        const fileUrl = full?.url || (full?.path ? `${base}/gradio_api/file=${full.path}` : '');
        if (!fileUrl || !fileUrl.startsWith(`${base}/`)) throw new Error('the Space finished without a result file');
        const file = await fetch(fileUrl, { headers, signal: abort.signal });
        if (!file.ok) throw new Error(`could not fetch the result (HTTP ${file.status})`);
        const audio = Buffer.from(await file.arrayBuffer());
        if (!audio.length) throw new Error('the result was empty');
        res.set('Content-Type', file.headers.get('content-type') || 'audio/wav');
        res.send(audio);
    } catch (error) {
        const timedOut = error?.name === 'AbortError';
        const reason = String(error?.message ?? error).slice(0, 300);
        const quota = /quota|exceeded|limit/i.test(reason);
        console.warn(`${LOG} singing request ${timedOut ? 'timed out' : 'failed'}: ${reason}`);
        const status = timedOut ? 504 : quota ? 429 : [401, 403, 404].includes(error?.status) ? error.status : 502;
        res.status(status).json({ error: timedOut ? 'the Space took too long' : reason, quota });
    } finally {
        clearTimeout(timer);
        singing = false;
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
    router.post('/stems', safe(handleStems));
    router.post('/sing', safe(handleSing));
    const mod = await loadSecrets();
    console.log(`${LOG} v${VERSION} ready${mod ? '' : " — could not open SillyTavern's key store; requests will be refused"}`);
}

export async function exit() { /* nothing to clean up */ }

export default { info, init, exit };
