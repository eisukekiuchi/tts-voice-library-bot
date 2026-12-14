require('dotenv/config');

const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');
const http = require('http');
const crypto = require('crypto');
const { composeChatMessage, dictionaryStats } = require('./text-normalizer');

const {
  Client,
  GatewayIntentBits,
  Events,
  PermissionFlagsBits,
  ChannelType,
  AttachmentBuilder,
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  ChannelSelectMenuBuilder,
  StringSelectMenuBuilder,
  EmbedBuilder,
  ModalBuilder,
  TextInputBuilder,
  TextInputStyle
} = require('discord.js');

const {
  joinVoiceChannel,
  createAudioPlayer,
  createAudioResource,
  AudioPlayerStatus,
  VoiceConnectionStatus,
  entersState,
  NoSubscriberBehavior
} = require('@discordjs/voice');

const PORT = Number(process.env.PORT || 3000);
const DATA_DIR = path.resolve(process.env.DATA_DIR || path.join(process.cwd(), 'data'));
const CACHE_DIR = path.resolve(process.env.CACHE_DIR || path.join(DATA_DIR, 'cache'));
const STATE_FILE = path.join(DATA_DIR, 'state.json');

const PREVIEW_TEXT = process.env.PREVIEW_TEXT || 'こんにちは。音声サンプルです。';
const FIRST_CHUNK_CHARS = Math.max(12, Number(process.env.TTS_FIRST_CHUNK_CHARS || 40));
const CHUNK_CHARS = Math.max(60, Number(process.env.TTS_CHUNK_CHARS || 140));
const MAX_TEXT_CHARS = Math.max(CHUNK_CHARS, Number(process.env.TTS_MAX_TEXT_CHARS || 6000));
const FAST_SYNTH_CONCURRENCY = Math.max(2, Number(process.env.TTS_FAST_CONCURRENCY || process.env.TTS_SYNTH_CONCURRENCY || 6));
const AI_SYNTH_CONCURRENCY = Math.max(1, Number(process.env.TTS_AI_CONCURRENCY || 2));
const MAX_PENDING_MESSAGES = Math.max(10, Number(process.env.TTS_MAX_PENDING_MESSAGES || 500));
const MAX_AUDIO_QUEUE = Math.max(100, Number(process.env.TTS_MAX_AUDIO_QUEUE || 3000));
const REQUEST_TIMEOUT_MS = Math.max(2000, Number(process.env.TTS_REQUEST_TIMEOUT_MS || 20000));
const DEFAULT_DUCK_VOLUME = Math.max(0.1, Math.min(1, Number(process.env.TTS_DUCK_VOLUME || 0.55)));
const DUCK_RELEASE_MS = Math.max(0, Number(process.env.TTS_DUCK_RELEASE_MS || 350));

fs.mkdirSync(DATA_DIR, { recursive: true });
fs.mkdirSync(CACHE_DIR, { recursive: true });

let state = { guilds: {}, voices: {}, favorites: {}, dictionaries: {}, users: {} };

try {
  if (fs.existsSync(STATE_FILE)) {
    const parsed = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
    state = {
      guilds: parsed.guilds || {},
      voices: parsed.voices || {},
      favorites: parsed.favorites || {},
      dictionaries: parsed.dictionaries || {},
      users: parsed.users || {}
    };
  }
} catch (e) {
  console.error('State load failed:', e);
}

let saveTimer = null;
function saveStateSoon() {
  if (saveTimer) return;
  saveTimer = setTimeout(async () => {
    saveTimer = null;
    try {
      const tmp = STATE_FILE + '.tmp';
      await fsp.writeFile(tmp, JSON.stringify(state, null, 2), 'utf8');
      await fsp.rename(tmp, STATE_FILE);
    } catch (e) {
      console.error('State save failed:', e);
    }
  }, 100);
}

function guildSettings(guildId) {
  if (!state.guilds[guildId]) {
    state.guilds[guildId] = {
      voice_id: null,
      source_channel_id: null,
      panel_channel_id: null,
      panel_message_id: null,
      settings_launcher_channel_id: null,
      settings_launcher_message_id: null,
      auto_join: true,
      duck_volume: DEFAULT_DUCK_VOLUME,
      tts_enabled: false,
      speed: 1,
      volume: 1
    };
    saveStateSoon();
  }
  return state.guilds[guildId];
}

function patchGuild(guildId, patch) {
  const g = guildSettings(guildId);
  Object.assign(g, patch);
  saveStateSoon();
  return g;
}

function userKey(guildId, userId) {
  return guildId + ':' + userId;
}

function userPrefs(guildId, userId) {
  const key = userKey(guildId, userId);
  if (!state.users[key]) {
    state.users[key] = {
      household_name: null,
      speak_name_prefix: true,
      voice_id: null,
      speed: null,
      volume: null
    };
    saveStateSoon();
  }
  return state.users[key];
}

function patchUser(guildId, userId, patch) {
  const p = userPrefs(guildId, userId);
  Object.assign(p, patch);
  saveStateSoon();
  return p;
}

function registeredHouseholdName(guildId, userId) {
  const value = userPrefs(guildId, userId).household_name;
  if (typeof value === 'string' && value.trim()) return value.trim();
  // Reuse the user's registered household name from another guild.
  for (const [key, prefs] of Object.entries(state.users)) {
    if (key.endsWith(':' + userId) && typeof prefs.household_name === 'string' && prefs.household_name.trim()) {
      return prefs.household_name.trim();
    }
  }
  return null;
}

function speakerName(member) {
  if (!member) return 'ユーザー';
  const household = registeredHouseholdName(member.guild.id, member.id);
  if (household) return household;

  // 家名が未登録なら、参加先サーバーのニックネームを優先する。
  // ニックネームがなければDiscordの表示名・ユーザー名へフォールバック。
  const names = [
    member.nickname,
    member.displayName,
    member.user && member.user.globalName,
    member.user && member.user.username
  ];
  return names.find(name => typeof name === 'string' && name.trim())?.trim() || 'ユーザー';
}

function effectivePrefs(guildId, userId) {
  const g = guildSettings(guildId);
  const p = userPrefs(guildId, userId);
  const available = Object.values(state.voices).filter(v => v.enabled !== false);
  const fastVoice = available.find(v => v.engine_id === 'voicevox-fast') || available[0];
  // 個人で声を選んでいないメンバーには、指定された8キャラクターから
  // ユーザーごとに安定した擬似ランダムなデフォルトを割り当てる。
  // 個人設定の voice_id がある場合は必ずそちらを優先する。
  const defaultNames = ['猫使ビィ', '櫻歌ミコ', 'もち子さん', '春日部つむぎ', 'ずんだもん', '四国めたん', 'コハク', 'まお'];
  const candidates = defaultNames.map(name =>
    available.find(v => v.name === name && /^(ノーマル|普通|normal)$/i.test(v.style || ''))
  ).filter(Boolean);
  const hash = crypto.createHash('sha256').update(userKey(guildId, userId)).digest();
  const assignedVoice = candidates.length ? candidates[hash.readUInt32BE(0) % candidates.length] : null;
  return {
    voice_id: p.voice_id || (assignedVoice && assignedVoice.id) || g.voice_id || (fastVoice ? fastVoice.id : null),
    speed: p.speed == null ? Number(g.speed || 1) : Number(p.speed),
    volume: p.volume == null ? Number(g.volume || 1) : Number(p.volume),
    speak_name_prefix: p.speak_name_prefix !== false
  };
}

function favoriteKey(guildId, userId) {
  return guildId + ':' + userId;
}

function isFavorite(guildId, userId, voiceId) {
  const key = favoriteKey(guildId, userId);
  return Array.isArray(state.favorites[key]) && state.favorites[key].includes(voiceId);
}

function toggleFavorite(guildId, userId, voiceId) {
  const key = favoriteKey(guildId, userId);
  const set = new Set(state.favorites[key] || []);
  if (set.has(voiceId)) set.delete(voiceId);
  else set.add(voiceId);
  state.favorites[key] = Array.from(set);
  saveStateSoon();
  return set.has(voiceId);
}

function listVoices(options) {
  options = options || {};
  const query = String(options.query || '').toLowerCase();
  let out = Object.values(state.voices).filter(v => v.enabled !== false);
  if (query) {
    out = out.filter(v => [v.name, v.style, v.engine_label, v.tags].filter(Boolean).join(' ').toLowerCase().includes(query));
  }
  if (options.favoritesOnly) {
    out = out.filter(v => isFavorite(options.guildId, options.userId, v.id));
  }
  return out.sort((a, b) => {
    const x = (a.engine_label || '') + '|' + (a.name || '') + '|' + (a.style || '');
    const y = (b.engine_label || '') + '|' + (b.name || '') + '|' + (b.style || '');
    return x.localeCompare(y, 'ja');
  });
}

function getVoice(id) {
  return id ? state.voices[id] || null : null;
}

function dictFor(guildId) {
  if (!state.dictionaries[guildId]) state.dictionaries[guildId] = {};
  return state.dictionaries[guildId];
}

function parseEngines() {
  try {
    const arr = JSON.parse(process.env.ENGINE_ENDPOINTS || '[]');
    return arr.map(x => ({
      id: String(x.id),
      label: String(x.label || x.id),
      url: String(x.url || '').replace(/\/$/, ''),
      type: String(x.type || 'voicevox')
    })).filter(x => x.id && x.url);
  } catch (e) {
    console.error('ENGINE_ENDPOINTS is invalid JSON:', e.message);
    return [];
  }
}

const engines = parseEngines();

async function fetchJson(url, options) {
  const res = await fetch(url, Object.assign({}, options || {}, { signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) }));
  if (!res.ok) throw new Error(res.status + ' ' + res.statusText + ': ' + await res.text());
  return res.json();
}

function makeVoiceId(engineId, speakerUuid, styleId) {
  return crypto.createHash('sha1').update(engineId + ':' + (speakerUuid || 'speaker') + ':' + styleId).digest('hex');
}

async function discoverEngine(engine) {
  if (engine.type !== 'voicevox') throw new Error('Unsupported engine type: ' + engine.type);
  const speakers = await fetchJson(engine.url + '/speakers');
  let count = 0;
  for (const speaker of speakers) {
    for (const style of speaker.styles || []) {
      const id = makeVoiceId(engine.id, speaker.speaker_uuid, style.id);
      state.voices[id] = {
        id,
        provider: 'voicevox_http',
        engine_id: engine.id,
        engine_label: engine.label,
        provider_voice_id: String(style.id),
        speaker_uuid: speaker.speaker_uuid || null,
        name: speaker.name || 'Unknown',
        style: style.name || null,
        tags: [speaker.name, style.name, engine.label].filter(Boolean).join(' '),
        enabled: true
      };
      count++;
    }
  }
  saveStateSoon();
  return count;
}

async function discoverAll() {
  const results = [];
  for (const engine of engines) {
    try {
      const count = await discoverEngine(engine);
      results.push({ engine: engine.label, count, ok: true });
    } catch (e) {
      results.push({ engine: engine.label, count: 0, ok: false, error: e.message });
    }
  }
  return results;
}

function findEngine(id) {
  return engines.find(e => e.id === id);
}

const synthInFlight = new Map();

async function synthesize(voice, text, options) {
  const engine = findEngine(voice.engine_id);
  if (!engine) throw new Error('Engine not configured: ' + voice.engine_id);
  const speaker = encodeURIComponent(voice.provider_voice_id);
  const query = await fetchJson(
    engine.url + '/audio_query?speaker=' + speaker + '&text=' + encodeURIComponent(text),
    { method: 'POST' }
  );
  query.speedScale = Number(options.speed || 1);
  query.volumeScale = Number(options.volume || 1);
  // 発話開始を最短化。VOICEVOX/AivisSpeech互換の前後無音を削る。
  query.prePhonemeLength = 0;
  query.postPhonemeLength = 0;

  const res = await fetch(engine.url + '/synthesis?speaker=' + speaker, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(query),
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)
  });
  if (!res.ok) throw new Error(res.status + ' ' + res.statusText + ': ' + await res.text());
  return Buffer.from(await res.arrayBuffer());
}

async function ensureAudio(voiceId, text, options) {
  const voice = getVoice(voiceId);
  if (!voice) throw new Error('Voice not found');
  const signature = crypto.createHash('sha1')
    .update(voiceId + ':' + text + ':' + Number(options.speed || 1) + ':' + Number(options.volume || 1))
    .digest('hex');
  const file = path.join(CACHE_DIR, signature + '.wav');

  if (fs.existsSync(file)) return file;
  if (synthInFlight.has(file)) return synthInFlight.get(file);

  const promise = (async () => {
    try {
      const buffer = await synthesize(voice, text, options);
      const tmp = file + '.' + process.pid + '.' + Date.now() + '.tmp';
      await fsp.writeFile(tmp, buffer);
      await fsp.rename(tmp, file);
      return file;
    } finally {
      synthInFlight.delete(file);
    }
  })();

  synthInFlight.set(file, promise);
  return promise;
}

const audioStates = new Map();

function audioState(guildId) {
  if (!audioStates.has(guildId)) {
    const player = createAudioPlayer({ behaviors: { noSubscriber: NoSubscriberBehavior.Play } });
    const s = {
      connection: null,
      player,
      queue: [],
      playing: false,
      dropped: 0,
      currentResource: null,
      speakingUsers: new Set(),
      duckReleaseTimer: null
    };
    player.on(AudioPlayerStatus.Playing, () => {
      console.log('[VOICE] player playing guild=' + guildId);
    });
    player.on(AudioPlayerStatus.Paused, () => {
      console.log('[VOICE] player paused guild=' + guildId);
    });
    player.on(AudioPlayerStatus.AutoPaused, () => {
      console.log('[VOICE] player auto-paused guild=' + guildId);
    });
    player.on(AudioPlayerStatus.Idle, () => {
      s.playing = false;
      s.currentResource = null;
      playNext(guildId).catch(console.error);
    });
    player.on('error', err => {
      console.error('Audio player error:', err);
      s.playing = false;
      s.currentResource = null;
      playNext(guildId).catch(console.error);
    });
    audioStates.set(guildId, s);
  }
  return audioStates.get(guildId);
}

function guildDuckVolume(guildId) {
  const g = guildSettings(guildId);
  const value = g.duck_volume == null ? DEFAULT_DUCK_VOLUME : Number(g.duck_volume);
  return Math.max(0.1, Math.min(1, Number.isFinite(value) ? value : DEFAULT_DUCK_VOLUME));
}

function applyDuckState(guildId) {
  const s = audioState(guildId);
  if (!s.currentResource || !s.currentResource.volume) return;
  const ducked = s.speakingUsers.size > 0;
  s.currentResource.volume.setVolume(ducked ? guildDuckVolume(guildId) : 1);
}

function bindSpeakingDucking(guild, connection) {
  const s = audioState(guild.id);
  s.speakingUsers.clear();

  connection.receiver.speaking.on('start', userId => {
    const member = guild.members.cache.get(userId);
    if (member && member.user.bot) return;

    if (s.duckReleaseTimer) {
      clearTimeout(s.duckReleaseTimer);
      s.duckReleaseTimer = null;
    }

    s.speakingUsers.add(userId);
    applyDuckState(guild.id);
  });

  connection.receiver.speaking.on('end', userId => {
    s.speakingUsers.delete(userId);
    if (s.speakingUsers.size > 0) return;

    if (s.duckReleaseTimer) clearTimeout(s.duckReleaseTimer);
    s.duckReleaseTimer = setTimeout(() => {
      s.duckReleaseTimer = null;
      if (s.speakingUsers.size === 0) applyDuckState(guild.id);
    }, DUCK_RELEASE_MS);
  });
}

async function connectChannel(channel) {
  if (!channel || !channel.guild) throw new Error('VCが見つかりません。');

  const s = audioState(channel.guild.id);
  const currentChannelId = s.connection && s.connection.joinConfig ? s.connection.joinConfig.channelId : null;
  if (currentChannelId === channel.id) return channel;

  if (s.connection) {
    try { s.connection.destroy(); } catch {}
  }

  const connection = joinVoiceChannel({
    channelId: channel.id,
    guildId: channel.guild.id,
    adapterCreator: channel.guild.voiceAdapterCreator,
    selfDeaf: false,
    selfMute: false
  });

  s.connection = connection;
  connection.subscribe(s.player);
  bindSpeakingDucking(channel.guild, connection);
  await entersState(connection, VoiceConnectionStatus.Ready, 15000);
  console.log('[VOICE] connected guild=' + channel.guild.id + ' channel=' + channel.id);
  return channel;
}

async function connectTo(member) {
  const guild = member.guild;
  const cachedState = guild.voiceStates.cache.get(member.id);
  const channel = (member.voice && member.voice.channel) || (cachedState && cachedState.channel);
  if (!channel) throw new Error('先にボイスチャンネルへ参加してください。');
  return connectChannel(channel);
}

function connectedChannelId(guildId) {
  const s = audioStates.get(guildId);
  return s && s.connection && s.connection.joinConfig ? s.connection.joinConfig.channelId : null;
}

function humanMembers(channel) {
  if (!channel || !channel.members) return [];
  return Array.from(channel.members.values()).filter(m => !m.user.bot);
}

function findOccupiedVoiceChannel(guild, excludeId) {
  return Array.from(guild.channels.cache.values())
    .filter(ch =>
      (ch.type === ChannelType.GuildVoice || ch.type === ChannelType.GuildStageVoice) &&
      ch.id !== excludeId &&
      humanMembers(ch).length > 0
    )
    .sort((a, b) => b.members.size - a.members.size)[0] || null;
}

function disconnect(guildId) {
  const s = audioState(guildId);
  s.queue = [];
  s.player.stop(true);
  if (s.duckReleaseTimer) {
    clearTimeout(s.duckReleaseTimer);
    s.duckReleaseTimer = null;
  }
  s.speakingUsers.clear();
  s.currentResource = null;
  if (s.connection) {
    try { s.connection.destroy(); } catch {}
    s.connection = null;
  }
}

function isConnected(guildId) {
  return !!(audioStates.get(guildId) && audioStates.get(guildId).connection);
}

function enqueue(guildId, file, interrupt) {
  const s = audioState(guildId);
  if (!s.connection) throw new Error('BOTがVCに接続していません。');

  if (interrupt) {
    s.queue.unshift(file);

    if (s.playing) {
      // 再生中なら現在の音声を止める。Idleイベントから次の試聴を即再生。
      s.player.stop(true);
    } else {
      // 待機中に stop() だけ呼んでも Idle イベントは発火しないため、
      // 明示的に再生開始する。
      playNext(guildId).catch(console.error);
    }
    return true;
  }

  if (s.queue.length >= MAX_AUDIO_QUEUE) {
    s.dropped++;
    return false;
  }

  s.queue.push(file);
  if (!s.playing) playNext(guildId).catch(console.error);
  return true;
}

async function playNext(guildId) {
  const s = audioState(guildId);
  if (s.playing || !s.connection) return;
  const next = s.queue.shift();
  if (!next) return;
  s.playing = true;
  const resource = createAudioResource(next, { inlineVolume: true });
  s.currentResource = resource;
  if (resource.volume) {
    resource.volume.setVolume(s.speakingUsers.size > 0 ? guildDuckVolume(guildId) : 1);
  }
  s.player.play(resource);
}

function skip(guildId) {
  audioState(guildId).player.stop(true);
}

function audioStats(guildId) {
  const s = audioState(guildId);
  return { connected: !!s.connection, queued: s.queue.length, playing: s.playing, dropped: s.dropped };
}

class TaskPool {
  constructor(concurrency, name) {
    this.concurrency = concurrency;
    this.name = name || 'pool';
    this.active = 0;
    this.high = [];
    this.normal = [];
  }

  run(fn, priority) {
    return new Promise((resolve, reject) => {
      const task = { fn, resolve, reject };
      if (priority === 0) this.high.push(task);
      else this.normal.push(task);
      this.pump();
    });
  }

  pump() {
    while (this.active < this.concurrency && (this.high.length || this.normal.length)) {
      const task = this.high.shift() || this.normal.shift();
      this.active++;
      Promise.resolve()
        .then(task.fn)
        .then(task.resolve, task.reject)
        .finally(() => {
          this.active--;
          this.pump();
        });
    }
  }

  stats() {
    return {
      name: this.name,
      active: this.active,
      waiting: this.high.length + this.normal.length,
      highWaiting: this.high.length,
      concurrency: this.concurrency
    };
  }
}

const enginePools = new Map();

function synthPoolForVoice(voiceId) {
  const voice = getVoice(voiceId);
  const engineId = voice ? voice.engine_id : 'default';
  const isAi = engineId === 'aivis';
  const key = isAi ? 'aivis' : engineId;
  if (!enginePools.has(key)) {
    enginePools.set(key, new TaskPool(
      isAi ? AI_SYNTH_CONCURRENCY : FAST_SYNTH_CONCURRENCY,
      key
    ));
  }
  return enginePools.get(key);
}

function synthPoolStats() {
  const rows = Array.from(enginePools.values()).map(pool => pool.stats());
  return {
    active: rows.reduce((n, x) => n + x.active, 0),
    waiting: rows.reduce((n, x) => n + x.waiting, 0),
    highWaiting: rows.reduce((n, x) => n + x.highWaiting, 0),
    concurrency: rows.reduce((n, x) => n + x.concurrency, 0),
    pools: rows
  };
}

const pipelineGuilds = new Map();

function pipelineGuild(guildId) {
  if (!pipelineGuilds.has(guildId)) {
    pipelineGuilds.set(guildId, { tail: Promise.resolve(), pending: 0, accepted: 0, rejected: 0, lastError: null });
  }
  return pipelineGuilds.get(guildId);
}

function cleanText(input) {
  return String(input || '')
    .replace(/```[\s\S]*?```/g, ' コード ')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/https?:\/\/\S+/gi, ' URL ')
    .replace(/<@!?(\d+)>/g, ' メンション ')
    .replace(/<#[0-9]+>/g, ' チャンネル ')
    .replace(/<a?:[^:>]+:[0-9]+>/g, ' 絵文字 ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, MAX_TEXT_CHARS);
}

function cutNatural(text, limit) {
  if (text.length <= limit) return text.length;
  const min = Math.max(1, Math.floor(limit * 0.45));
  let cut = -1;
  for (const token of ['。', '！', '？', '、', ',', ' ', '\n']) {
    const idx = text.lastIndexOf(token, limit);
    if (idx >= min) cut = Math.max(cut, idx + token.length);
  }
  return cut > 0 ? cut : limit;
}

function splitText(input, options = {}) {
  // Chat messages were already protected and normalized before the name prefix
  // was attached. Do not run their custom readings or inline code through a
  // second cleanup pass. Announcements retain their existing cleanup path.
  let text = options.prepared ? String(input || '').trim().slice(0, MAX_TEXT_CHARS) : cleanText(input);
  const out = [];
  let first = true;

  while (text.length) {
    const limit = first ? FIRST_CHUNK_CHARS : CHUNK_CHARS;
    if (text.length <= limit) {
      out.push(text);
      break;
    }

    const cut = cutNatural(text, limit);
    const part = text.slice(0, cut).trim();
    if (part) out.push(part);
    text = text.slice(cut).trim();
    first = false;
  }

  return out;
}

function queueMessage(guildId, voiceId, text, speed, volume, options = {}) {
  const g = pipelineGuild(guildId);
  if (g.pending >= MAX_PENDING_MESSAGES) {
    g.rejected++;
    return false;
  }

  const chunks = splitText(text, options);
  if (!chunks.length) return false;

  g.pending++;
  g.accepted++;

  const pool = synthPoolForVoice(voiceId);
  const generated = chunks.map((chunk, index) =>
    pool.run(
      () => ensureAudio(voiceId, chunk, { speed, volume }),
      index === 0 ? 0 : 1
    )
  );
  const previous = g.tail.catch(() => {});

  g.tail = previous.then(async () => {
    try {
      for (const filePromise of generated) {
        const file = await filePromise;
        enqueue(guildId, file, false);
      }
    } catch (e) {
      g.lastError = e.message || String(e);
      console.error('TTS pipeline error:', e);
    } finally {
      g.pending = Math.max(0, g.pending - 1);
    }
  });

  return true;
}

function pipelineStats(guildId) {
  const g = pipelineGuild(guildId);
  const pools = synthPoolStats();
  return {
    active: pools.active,
    waiting: pools.waiting,
    highWaiting: pools.highWaiting,
    concurrency: pools.concurrency,
    pools: pools.pools,
    pending: g.pending,
    accepted: g.accepted,
    rejected: g.rejected,
    lastError: g.lastError
  };
}

function voiceLabel(settings) {
  const v = getVoice(settings.voice_id);
  if (!v) return '未選択';
  return v.name + (v.style ? ' / ' + v.style : '');
}

function controlPanel(guildId) {
  const g = guildSettings(guildId);
  const embed = new EmbedBuilder()
    .setTitle('🔊 読み上げBOT')
    .setDescription('コマンド不要。下のボタンだけで操作できます。')
    .addFields(
      { name: 'VC', value: isConnected(guildId) ? '🟢 接続中' : '⚫ 未接続', inline: true },
      { name: '読み上げ', value: g.tts_enabled ? '🟢 ON' : '⚫ OFF', inline: true },
      { name: '既定の声', value: voiceLabel(g) + '\n各自の声・速度・音量は「自分用BOT設定」から変更', inline: false },
      { name: '読み上げ対象', value: g.source_channel_id ? '<#' + g.source_channel_id + '>' : '未設定', inline: true },
      { name: '速度', value: Number(g.speed).toFixed(2) + 'x', inline: true },
      { name: '音量', value: Math.round(Number(g.volume) * 100) + '%', inline: true }
    );

  const row1 = new ActionRowBuilder().addComponents(
    new ButtonBuilder().setCustomId('tts:join').setLabel('VC接続').setEmoji('🔊').setStyle(ButtonStyle.Success),
    new ButtonBuilder().setCustomId('tts:leave').setLabel('切断').setStyle(ButtonStyle.Danger),
    new ButtonBuilder().setCustomId('tts:toggle').setLabel(g.tts_enabled ? '読み上げOFF' : '読み上げON').setEmoji('📢').setStyle(ButtonStyle.Primary),
    new ButtonBuilder().setCustomId('tts:skip').setLabel('スキップ').setEmoji('⏭️').setStyle(ButtonStyle.Secondary),
    new ButtonBuilder().setCustomId('tts:status').setLabel('混雑状況').setEmoji('⚡').setStyle(ButtonStyle.Secondary)
  );

  const row2 = new ActionRowBuilder().addComponents(
    new ButtonBuilder().setCustomId('tts:library').setLabel('ボイス一覧').setEmoji('🎙️').setStyle(ButtonStyle.Primary),
    new ButtonBuilder().setCustomId('tts:favorites').setLabel('お気に入り').setEmoji('⭐').setStyle(ButtonStyle.Secondary),
    new ButtonBuilder().setCustomId('settings:open').setLabel('自分用BOT設定').setEmoji('👤').setStyle(ButtonStyle.Primary),
    new ButtonBuilder().setCustomId('tts:setchannel').setLabel('読み上げCH変更').setEmoji('📖').setStyle(ButtonStyle.Success)
  );

  const row3 = new ActionRowBuilder().addComponents(
    new ButtonBuilder().setCustomId('tts:speeddown').setLabel('速度 −').setStyle(ButtonStyle.Secondary),
    new ButtonBuilder().setCustomId('tts:speedup').setLabel('速度 ＋').setStyle(ButtonStyle.Secondary),
    new ButtonBuilder().setCustomId('tts:voldown').setLabel('音量 −').setStyle(ButtonStyle.Secondary),
    new ButtonBuilder().setCustomId('tts:volup').setLabel('音量 ＋').setStyle(ButtonStyle.Secondary),
    new ButtonBuilder().setCustomId('tts:admin').setLabel('管理').setEmoji('⚙️').setStyle(ButtonStyle.Secondary)
  );

  return { embeds: [embed], components: [row1, row2, row3] };
}

function personalPanel(guildId, userId) {
  const p = effectivePrefs(guildId, userId);
  const voice = getVoice(p.voice_id);
  const g = guildSettings(guildId);

  const embed = new EmbedBuilder()
    .setTitle('👤 自分用BOT設定')
    .setDescription('この画面はあなたにしか見えません。あなたの発言だけに適用されます。')
    .addFields(
      { name: '家名', value: registeredHouseholdName(guildId, userId) || '未登録（サーバー表示名を使用）', inline: false },
      { name: '本文前の家名', value: p.speak_name_prefix ? '🟢 読む' : '⚫ 読まない', inline: true },
      { name: '自分の声', value: voice ? voice.name + (voice.style ? ' / ' + voice.style : '') : '未選択', inline: false },
      { name: '速度', value: Number(p.speed).toFixed(2) + 'x', inline: true },
      { name: '音量', value: Math.round(Number(p.volume) * 100) + '%', inline: true },
      { name: '読み上げ対象', value: g.source_channel_id ? '<#' + g.source_channel_id + '>' : '未設定', inline: false }
    );

  const row1 = new ActionRowBuilder().addComponents(
    new ButtonBuilder().setCustomId('personal:household').setLabel('家名登録・変更').setEmoji('🏷️').setStyle(ButtonStyle.Primary),
    new ButtonBuilder().setCustomId('personal:fastvoices').setLabel('神速ボイス').setEmoji('⚡').setStyle(ButtonStyle.Success),
    new ButtonBuilder().setCustomId('personal:library').setLabel('全ボイス').setEmoji('🎙️').setStyle(ButtonStyle.Primary),
    new ButtonBuilder().setCustomId('personal:favorites').setLabel('お気に入り').setEmoji('⭐').setStyle(ButtonStyle.Secondary),
    new ButtonBuilder().setCustomId('personal:search').setLabel('検索').setEmoji('🔎').setStyle(ButtonStyle.Secondary)
  );

  const row2 = new ActionRowBuilder().addComponents(
    new ButtonBuilder().setCustomId('personal:preview').setLabel('試聴').setEmoji('🔊').setStyle(ButtonStyle.Secondary),
    new ButtonBuilder().setCustomId('personal:speeddown').setLabel('速度 −').setStyle(ButtonStyle.Secondary),
    new ButtonBuilder().setCustomId('personal:speedup').setLabel('速度 ＋').setStyle(ButtonStyle.Secondary),
    new ButtonBuilder().setCustomId('personal:voldown').setLabel('音量 −').setStyle(ButtonStyle.Secondary),
    new ButtonBuilder().setCustomId('personal:volup').setLabel('音量 ＋').setStyle(ButtonStyle.Secondary)
  );

  const row3 = new ActionRowBuilder().addComponents(
    new ButtonBuilder()
      .setCustomId('personal:nameprefix')
      .setLabel(p.speak_name_prefix ? '文頭家名：ON' : '文頭家名：OFF')
      .setEmoji('🏷️')
      .setStyle(p.speak_name_prefix ? ButtonStyle.Success : ButtonStyle.Secondary),
    new ButtonBuilder().setCustomId('personal:reset').setLabel('既定値に戻す').setStyle(ButtonStyle.Danger)
  );

  return { embeds: [embed], components: [row1, row2, row3] };
}

function householdModal(guildId, userId) {
  const current = registeredHouseholdName(guildId, userId);
  const modal = new ModalBuilder().setCustomId('modal:household').setTitle('家名登録');
  const input = new TextInputBuilder()
    .setCustomId('household_name')
    .setLabel('家名')
    .setPlaceholder('例：えにぐま')
    .setRequired(true)
    .setMinLength(1)
    .setMaxLength(32)
    .setStyle(TextInputStyle.Short);

  if (current) input.setValue(current);

  modal.addComponents(new ActionRowBuilder().addComponents(input));
  return modal;
}

function searchModal() {
  const modal = new ModalBuilder().setCustomId('modal:search').setTitle('ボイス検索');
  const q = new TextInputBuilder()
    .setCustomId('query')
    .setLabel('声名・スタイル・エンジン名')
    .setPlaceholder('例：女性 / アニメ / ずんだもん / Aivis')
    .setRequired(true)
    .setMaxLength(80)
    .setStyle(TextInputStyle.Short);
  modal.addComponents(new ActionRowBuilder().addComponents(q));
  return modal;
}

function dictAddModal() {
  const modal = new ModalBuilder().setCustomId('modal:dict:add').setTitle('読み上げ辞書に追加');
  const a = new TextInputBuilder().setCustomId('word').setLabel('元の表記').setRequired(true).setMaxLength(80).setStyle(TextInputStyle.Short);
  const b = new TextInputBuilder().setCustomId('reading').setLabel('読み方').setRequired(true).setMaxLength(120).setStyle(TextInputStyle.Short);
  modal.addComponents(new ActionRowBuilder().addComponents(a), new ActionRowBuilder().addComponents(b));
  return modal;
}

function dictRemoveModal() {
  const modal = new ModalBuilder().setCustomId('modal:dict:remove').setTitle('読み上げ辞書から削除');
  const a = new TextInputBuilder().setCustomId('word').setLabel('削除する表記').setRequired(true).setMaxLength(80).setStyle(TextInputStyle.Short);
  modal.addComponents(new ActionRowBuilder().addComponents(a));
  return modal;
}

function adminPanel(guildId) {
  const duck = guildDuckVolume(guildId);
  const embed = new EmbedBuilder()
    .setTitle('⚙️ 管理者メニュー')
    .setDescription('ここもボタン操作です。')
    .addFields({
      name: '誰かがVCで話している間のBOT音量',
      value: Math.round(duck * 100) + '%',
      inline: true
    });

  const row1 = new ActionRowBuilder().addComponents(
    new ButtonBuilder().setCustomId('admin:refreshvoices').setLabel('ボイス再読込').setEmoji('🔄').setStyle(ButtonStyle.Primary),
    new ButtonBuilder().setCustomId('admin:dictadd').setLabel('辞書追加').setEmoji('➕').setStyle(ButtonStyle.Secondary),
    new ButtonBuilder().setCustomId('admin:dictremove').setLabel('辞書削除').setEmoji('🗑️').setStyle(ButtonStyle.Secondary),
    new ButtonBuilder().setCustomId('admin:dictlist').setLabel('辞書一覧').setEmoji('📚').setStyle(ButtonStyle.Secondary)
  );
  const row2 = new ActionRowBuilder().addComponents(
    new ButtonBuilder().setCustomId('admin:duckdown').setLabel('会話中音量 −10%').setStyle(ButtonStyle.Secondary),
    new ButtonBuilder().setCustomId('admin:duckup').setLabel('会話中音量 ＋10%').setStyle(ButtonStyle.Secondary),
    new ButtonBuilder().setCustomId('admin:movepanel').setLabel('設定パネルを移動').setEmoji('📌').setStyle(ButtonStyle.Success)
  );
  return { embeds: [embed], components: [row1, row2] };
}

const sessions = new Map();

function createSession(guildId, userId, items, label) {
  const id = crypto.randomBytes(4).toString('hex');
  const s = { id, guildId, userId, items, index: 0, label: label || '', createdAt: Date.now() };
  sessions.set(id, s);
  return s;
}

setInterval(() => {
  const cutoff = Date.now() - 30 * 60 * 1000;
  for (const pair of sessions.entries()) {
    if (pair[1].createdAt < cutoff) sessions.delete(pair[0]);
  }
}, 5 * 60 * 1000).unref();

function libraryCard(session) {
  const count = session.items.length;
  const voice = count ? session.items[session.index] : null;
  const embed = new EmbedBuilder().setTitle('🎙️ ボイスライブラリ');

  if (!voice) {
    embed.setDescription('条件に一致するボイスがありません。');
    const row = new ActionRowBuilder().addComponents(
      new ButtonBuilder().setCustomId('voice:empty:all').setLabel('全ボイス').setStyle(ButtonStyle.Primary),
      new ButtonBuilder().setCustomId('voice:empty:search').setLabel('検索をやり直す').setStyle(ButtonStyle.Secondary)
    );
    return { embeds: [embed], components: [row] };
  }

  const fav = isFavorite(session.guildId, session.userId, voice.id);
  embed.setDescription('## ' + voice.name + (voice.style ? '\n' + voice.style : ''))
    .addFields(
      { name: '音声エンジン', value: voice.engine_label || 'Unknown', inline: true },
      { name: '位置', value: (session.index + 1) + ' / ' + count, inline: true },
      { name: 'お気に入り', value: fav ? '⭐ 登録済み' : '—', inline: true }
    )
    .setFooter({ text: session.label || '全ボイス' });

  const row1 = new ActionRowBuilder().addComponents(
    new ButtonBuilder().setCustomId('voice:' + session.id + ':prev').setLabel('◀ 前へ').setStyle(ButtonStyle.Secondary).setDisabled(count <= 1),
    new ButtonBuilder().setCustomId('voice:' + session.id + ':preview').setLabel('VCで試聴').setEmoji('🔊').setStyle(ButtonStyle.Primary),
    new ButtonBuilder().setCustomId('voice:' + session.id + ':file').setLabel('音声で試聴').setEmoji('🎧').setStyle(ButtonStyle.Secondary),
    new ButtonBuilder().setCustomId('voice:' + session.id + ':select').setLabel('この声にする').setEmoji('✅').setStyle(ButtonStyle.Success),
    new ButtonBuilder().setCustomId('voice:' + session.id + ':next').setLabel('次へ ▶').setStyle(ButtonStyle.Secondary).setDisabled(count <= 1)
  );

  const row2 = new ActionRowBuilder().addComponents(
    new ButtonBuilder().setCustomId('voice:' + session.id + ':fav').setLabel(fav ? 'お気に入り解除' : 'お気に入り').setEmoji('⭐').setStyle(fav ? ButtonStyle.Danger : ButtonStyle.Secondary),
    new ButtonBuilder().setCustomId('voice:' + session.id + ':search').setLabel('検索').setEmoji('🔎').setStyle(ButtonStyle.Secondary),
    new ButtonBuilder().setCustomId('voice:' + session.id + ':all').setLabel('全ボイス').setStyle(ButtonStyle.Secondary),
    new ButtonBuilder().setCustomId('voice:' + session.id + ':favorites').setLabel('お気に入りだけ').setEmoji('⭐').setStyle(ButtonStyle.Secondary)
  );

  return { embeds: [embed], components: [row1, row2] };
}

const client = new Client({
  intents: [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildVoiceStates,
    GatewayIntentBits.GuildMessages,
    GatewayIntentBits.MessageContent
  ]
});

function isAdmin(interaction) {
  return !!(interaction.memberPermissions && interaction.memberPermissions.has(PermissionFlagsBits.ManageGuild));
}

async function memberFor(interaction) {
  return interaction.guild.members.fetch(interaction.user.id);
}

function canSend(channel) {
  if (!channel || !channel.isTextBased?.() || channel.isDMBased?.()) return false;
  const me = channel.guild.members.me;
  if (!me) return false;
  const perms = channel.permissionsFor(me);
  return !!(perms && perms.has(PermissionFlagsBits.ViewChannel) && perms.has(PermissionFlagsBits.SendMessages));
}

function pickPanelChannel(guild) {
  const envId = process.env.PANEL_CHANNEL_ID;
  if (envId) {
    const c = guild.channels.cache.get(envId);
    if (canSend(c)) return c;
  }

  const g = guildSettings(guild.id);
  if (g.panel_channel_id) {
    const c = guild.channels.cache.get(g.panel_channel_id);
    if (canSend(c)) return c;
  }

  if (canSend(guild.systemChannel)) return guild.systemChannel;

  const channels = Array.from(guild.channels.cache.values())
    .filter(c => c.type === ChannelType.GuildText && canSend(c))
    .sort((a, b) => a.rawPosition - b.rawPosition);

  const preferred = ['読み上げ', 'tts', 'bot', 'bot操作'];
  for (const name of preferred) {
    const c = channels.find(x => x.name.toLowerCase().includes(name.toLowerCase()));
    if (c) return c;
  }

  return channels[0] || null;
}

async function installPanel(guild, requestedChannel) {
  const channel = requestedChannel || pickPanelChannel(guild);
  if (!channel) return null;

  const g = guildSettings(guild.id);
  if (g.panel_channel_id === channel.id && g.panel_message_id) {
    try {
      const old = await channel.messages.fetch(g.panel_message_id);
      await old.edit(controlPanel(guild.id));
      return old;
    } catch {}
  }

  const msg = await channel.send(controlPanel(guild.id));
  patchGuild(guild.id, { panel_channel_id: channel.id, panel_message_id: msg.id });
  return msg;
}

async function refreshPanel(guild) {
  const g = guildSettings(guild.id);
  if (!g.panel_channel_id || !g.panel_message_id) return false;
  try {
    const c = await guild.channels.fetch(g.panel_channel_id);
    const msg = await c.messages.fetch(g.panel_message_id);
    await msg.edit(controlPanel(guild.id));
    return true;
  } catch {
    return false;
  }
}

function settingsLauncherPayload() {
  const embed = new EmbedBuilder()
    .setTitle('🔊 読み上げBOT 個人設定')
    .setDescription('下のボタンを押すと、**自分にしか見えない設定画面**が開きます。\n声・速度・音量はユーザーごとに別々です。');

  const row = new ActionRowBuilder().addComponents(
    new ButtonBuilder().setCustomId('settings:open').setLabel('自分用BOT設定を開く').setEmoji('👤').setStyle(ButtonStyle.Primary)
  );
  return { embeds: [embed], components: [row] };
}

async function ensureSettingsLauncher(guild) {
  // 個人設定ボタンはメイン設定パネルに常設する。
  // 読み上げ対象チャンネルには設定メッセージを投稿しない。
  return null;
}

async function showLibrary(interaction, query, favoritesOnly, edit) {
  const items = listVoices({
    query: query || '',
    favoritesOnly: !!favoritesOnly,
    guildId: interaction.guildId,
    userId: interaction.user.id
  });
  const label = query || (favoritesOnly ? '⭐ お気に入り' : '');
  const session = createSession(interaction.guildId, interaction.user.id, items, label);
  const payload = libraryCard(session);
  if (edit) return interaction.update(payload);
  return interaction.reply(Object.assign({}, payload, { ephemeral: true }));
}

async function previewVoice(interaction, voice, asFile) {
  const p = effectivePrefs(interaction.guildId, interaction.user.id);

  if (!asFile && !isConnected(interaction.guildId)) {
    const member = await memberFor(interaction);
    await connectTo(member);
    await refreshPanel(interaction.guild).catch(() => {});
  }

  const file = await synthPoolForVoice(voice.id).run(
    () => ensureAudio(voice.id, PREVIEW_TEXT, { speed: p.speed, volume: p.volume }),
    0
  );

  if (asFile) {
    const name = (voice.name + '-' + (voice.style || 'voice')).replace(/[\\/:*?"<>|]/g, '_');
    return interaction.followUp({
      content: '🎧 **' + voice.name + (voice.style ? ' / ' + voice.style : '') + '** のサンプル',
      files: [new AttachmentBuilder(file, { name: name + '.wav' })],
      ephemeral: true
    });
  }

  enqueue(interaction.guildId, file, true);
}

client.on('error', error => {
  console.error('Discord client error:', error);
});

process.on('unhandledRejection', reason => {
  console.error('Unhandled rejection:', reason);
});

process.on('uncaughtException', error => {
  console.error('Uncaught exception:', error);
});

client.once(Events.ClientReady, async ready => {
  console.log('Ready as ' + ready.user.tag);

  try {
    await ready.application.commands.set([]);
    for (const guild of ready.guilds.cache.values()) {
      try { await guild.commands.set([]); } catch {}
    }
  } catch (e) {
    console.warn('Command cleanup skipped:', e.message);
  }

  const found = await discoverAll();
  console.log('Voice discovery:', found);

  for (const guild of ready.guilds.cache.values()) {
    try {
      if (!await refreshPanel(guild)) await installPanel(guild);
      await ensureSettingsLauncher(guild);
    } catch (e) {
      console.error('Panel install failed for ' + guild.id + ':', e.message);
    }
  }
});

client.on(Events.GuildCreate, async guild => {
  try {
    await discoverAll();
    await installPanel(guild);
  } catch (e) {
    console.error('Guild setup failed:', e);
  }
});

const channelSessions = new Map();

async function createChannelSession(interaction, purpose) {
  const fetched = await interaction.guild.channels.fetch();
  const channels = Array.from(fetched.values())
    .filter(Boolean)
    .filter(ch =>
      ch.type === ChannelType.GuildText ||
      ch.type === ChannelType.GuildAnnouncement ||
      ch.type === ChannelType.PublicThread ||
      ch.type === ChannelType.PrivateThread ||
      ch.type === ChannelType.AnnouncementThread
    )
    .sort((a, b) => {
      const ac = a.parent ? a.parent.rawPosition : -1;
      const bc = b.parent ? b.parent.rawPosition : -1;
      if (ac !== bc) return ac - bc;
      return (a.rawPosition || 0) - (b.rawPosition || 0);
    })
    .map(ch => ({
      id: ch.id,
      name: ch.name,
      category: ch.parent ? ch.parent.name : 'カテゴリなし',
      type: ch.type
    }));

  const id = crypto.randomBytes(4).toString('hex');
  const session = { id, guildId: interaction.guildId, userId: interaction.user.id, channels, page: 0, purpose: purpose || 'source', createdAt: Date.now() };
  channelSessions.set(id, session);
  return session;
}

function channelPickerPayload(session) {
  const pageSize = 24;
  const pages = Math.max(1, Math.ceil(session.channels.length / pageSize));
  session.page = Math.max(0, Math.min(session.page, pages - 1));
  const start = session.page * pageSize;
  const items = session.channels.slice(start, start + pageSize);

  const select = new StringSelectMenuBuilder()
    .setCustomId('chpick:' + session.id + ':select')
    .setPlaceholder(items.length ? '読み上げ対象を選択' : '選択できるチャンネルがありません')
    .setMinValues(items.length ? 1 : 0)
    .setMaxValues(items.length ? 1 : 0)
    .setDisabled(items.length === 0);

  if (items.length) {
    select.addOptions(items.map(ch => ({
      label: ('# ' + ch.name).slice(0, 100),
      description: ch.category.slice(0, 100),
      value: ch.id
    })));
  } else {
    select.addOptions({ label: '利用可能なチャンネルなし', value: 'none', description: 'BOTの権限を確認してください' });
  }

  const row1 = new ActionRowBuilder().addComponents(select);
  const row2 = new ActionRowBuilder().addComponents(
    new ButtonBuilder().setCustomId('chpick:' + session.id + ':prev').setLabel('◀ 前へ').setStyle(ButtonStyle.Secondary).setDisabled(session.page <= 0),
    new ButtonBuilder().setCustomId('chpick:' + session.id + ':next').setLabel('次へ ▶').setStyle(ButtonStyle.Secondary).setDisabled(session.page >= pages - 1)
  );

  return {
    content: (session.purpose === 'panel' ? '📌 **設定パネルの移動先を選択**' : '📖 **読み上げ対象チャンネルを選択**') + '\n全 ' + session.channels.length + ' 件 / ' + (session.page + 1) + ' / ' + pages + ' ページ',
    components: [row1, row2]
  };
}

client.on(Events.InteractionCreate, async interaction => {
  try {
    if (!interaction.guildId) return;

    if (interaction.isChatInputCommand()) {
      return interaction.reply(Object.assign(
        { content: 'このBOTはコマンド不要です。ボタンを使ってください。', ephemeral: true },
        controlPanel(interaction.guildId)
      ));
    }

    if (interaction.isModalSubmit()) {
      if (interaction.customId === 'modal:household') {
        const value = interaction.fields.getTextInputValue('household_name').trim();
        if (!value) return interaction.reply({ content: '家名を入力してください。', ephemeral: true });
        patchUser(interaction.guildId, interaction.user.id, { household_name: value });
        return interaction.reply(Object.assign(
          { content: '✅ 家名を **' + value + '** に登録しました。', ephemeral: true },
          personalPanel(interaction.guildId, interaction.user.id)
        ));
      }

      if (interaction.customId === 'modal:search') {
        const q = interaction.fields.getTextInputValue('query').trim();
        return showLibrary(interaction, q, false, false);
      }

      if (interaction.customId === 'modal:dict:add') {
        if (!isAdmin(interaction)) return interaction.reply({ content: '管理者だけが変更できます。', ephemeral: true });
        const word = interaction.fields.getTextInputValue('word').trim();
        const reading = interaction.fields.getTextInputValue('reading').trim();
        dictFor(interaction.guildId)[word] = reading;
        saveStateSoon();
        return interaction.reply({ content: '✅ 辞書に追加しました：**' + word + ' → ' + reading + '**', ephemeral: true });
      }

      if (interaction.customId === 'modal:dict:remove') {
        if (!isAdmin(interaction)) return interaction.reply({ content: '管理者だけが変更できます。', ephemeral: true });
        const word = interaction.fields.getTextInputValue('word').trim();
        const d = dictFor(interaction.guildId);
        const existed = Object.prototype.hasOwnProperty.call(d, word);
        delete d[word];
        saveStateSoon();
        return interaction.reply({ content: existed ? '🗑️ **' + word + '** を削除しました。' : 'その単語は辞書にありません。', ephemeral: true });
      }

      return;
    }

    if (interaction.isStringSelectMenu()) {
      if (interaction.customId.startsWith('chpick:')) {
        const parts = interaction.customId.split(':');
        const session = channelSessions.get(parts[1]);
        if (!session || session.guildId !== interaction.guildId || session.userId !== interaction.user.id) {
          return interaction.reply({ content: 'このチャンネル選択画面は期限切れです。もう一度開いてください。', ephemeral: true });
        }

        const selected = interaction.values && interaction.values[0];
        const found = session.channels.find(ch => ch.id === selected);
        if (!found) return interaction.reply({ content: 'チャンネルを選択できませんでした。', ephemeral: true });

        if (session.purpose === 'panel') {
          const target = await interaction.guild.channels.fetch(found.id).catch(() => null);
          if (!target || !canSend(target)) {
            return interaction.update({ content: '⚠️ そのチャンネルにはBOTが投稿できません。', components: [] });
          }

          const g = guildSettings(interaction.guildId);
          const oldChannelId = g.panel_channel_id;
          const oldMessageId = g.panel_message_id;

          const newMessage = await target.send(controlPanel(interaction.guildId));
          patchGuild(interaction.guildId, {
            panel_channel_id: target.id,
            panel_message_id: newMessage.id
          });

          if (oldChannelId && oldMessageId) {
            const oldChannel = await interaction.guild.channels.fetch(oldChannelId).catch(() => null);
            if (oldChannel) {
              const oldMessage = await oldChannel.messages.fetch(oldMessageId).catch(() => null);
              if (oldMessage && oldMessage.id !== newMessage.id) await oldMessage.delete().catch(() => {});
            }
          }

          return interaction.update({
            content: '✅ 設定パネルを <#' + target.id + '> に移動しました。',
            components: []
          });
        }

        patchGuild(interaction.guildId, { source_channel_id: found.id });
        await refreshPanel(interaction.guild);
        return interaction.update({
          content: '✅ 読み上げ対象を <#' + found.id + '> に変更しました。',
          components: []
        });
      }
      return;
    }

    if (interaction.isChannelSelectMenu()) {
      if (interaction.customId === 'tts:channelselect') {
        const selected = interaction.values && interaction.values[0];
        if (!selected) return interaction.reply({ content: 'チャンネルを選択してください。', ephemeral: true });

        const channel = await interaction.guild.channels.fetch(selected).catch(() => null);
        if (!channel || channel.type !== ChannelType.GuildText) {
          return interaction.reply({ content: 'テキストチャンネルを選択してください。', ephemeral: true });
        }

        patchGuild(interaction.guildId, { source_channel_id: channel.id });
        await refreshPanel(interaction.guild);
        return interaction.update({
          content: '✅ 読み上げ対象を <#' + channel.id + '> に変更しました。',
          components: []
        });
      }
      return;
    }

    if (!interaction.isButton()) return;

    if (interaction.customId === 'voice:empty:all') return showLibrary(interaction, '', false, false);
    if (interaction.customId === 'voice:empty:search') return interaction.showModal(searchModal());

    if (interaction.customId === 'settings:open') {
      if (!registeredHouseholdName(interaction.guildId, interaction.user.id)) {
        return interaction.showModal(householdModal(interaction.guildId, interaction.user.id));
      }
      return interaction.reply(Object.assign({}, personalPanel(interaction.guildId, interaction.user.id), { ephemeral: true }));
    }

    if (interaction.customId.startsWith('personal:')) {
      const action = interaction.customId.split(':')[1];
      const current = effectivePrefs(interaction.guildId, interaction.user.id);

      if (action === 'household') return interaction.showModal(householdModal(interaction.guildId, interaction.user.id));
      if (action === 'nameprefix') {
        patchUser(interaction.guildId, interaction.user.id, { speak_name_prefix: !current.speak_name_prefix });
        return interaction.update(personalPanel(interaction.guildId, interaction.user.id));
      }
      if (action === 'fastvoices') return showLibrary(interaction, 'VOICEVOX 神速', false, false);
      if (action === 'library') return showLibrary(interaction, '', false, false);
      if (action === 'favorites') return showLibrary(interaction, '', true, false);
      if (action === 'search') return interaction.showModal(searchModal());

      if (action === 'preview') {
        const voice = getVoice(current.voice_id);
        if (!voice) return interaction.reply({ content: '先に声を選んでください。', ephemeral: true });
        await interaction.deferReply({ ephemeral: true });
        try {
          await previewVoice(interaction, voice, false);
          await interaction.editReply('🔊 **' + voice.name + (voice.style ? ' / ' + voice.style : '') + '** をVCで試聴しています。');
        } catch (e) {
          await interaction.editReply('⚠️ ' + (e.message || '試聴できませんでした。'));
        }
        return;
      }

      if (action === 'speeddown' || action === 'speedup') {
        const next = Math.max(0.5, Math.min(2, Number(current.speed) + (action === 'speedup' ? 0.1 : -0.1)));
        patchUser(interaction.guildId, interaction.user.id, { speed: Number(next.toFixed(2)) });
      } else if (action === 'voldown' || action === 'volup') {
        const next = Math.max(0.1, Math.min(2, Number(current.volume) + (action === 'volup' ? 0.1 : -0.1)));
        patchUser(interaction.guildId, interaction.user.id, { volume: Number(next.toFixed(2)) });
      } else if (action === 'reset') {
        patchUser(interaction.guildId, interaction.user.id, {
          voice_id: null,
          speed: null,
          volume: null,
          speak_name_prefix: true
        });
      }

      return interaction.update(personalPanel(interaction.guildId, interaction.user.id));
    }

    if (interaction.customId.startsWith('chpick:')) {
      const parts = interaction.customId.split(':');
      const session = channelSessions.get(parts[1]);
      const action = parts[2];
      if (!session || session.guildId !== interaction.guildId || session.userId !== interaction.user.id) {
        return interaction.reply({ content: 'このチャンネル選択画面は期限切れです。もう一度開いてください。', ephemeral: true });
      }
      if (action === 'prev') session.page--;
      if (action === 'next') session.page++;
      return interaction.update(channelPickerPayload(session));
    }

    if (interaction.customId.startsWith('tts:')) {
      const action = interaction.customId.split(':')[1];

      if (action === 'join') {
        await interaction.deferUpdate();
        await connectTo(await memberFor(interaction));
        return interaction.editReply(controlPanel(interaction.guildId));
      }

      if (action === 'leave') disconnect(interaction.guildId);
      else if (action === 'toggle') patchGuild(interaction.guildId, { tts_enabled: !guildSettings(interaction.guildId).tts_enabled });
      else if (action === 'skip') skip(interaction.guildId);
      else if (action === 'status') {
        const p = pipelineStats(interaction.guildId);
        const a = audioStats(interaction.guildId);
        return interaction.reply({
          content:
            '⚡ **現在の処理状況**\n' +
            '生成中: **' + p.active + '/' + p.concurrency + '**\n' +
            '生成待ち: **' + p.waiting + '**（先頭優先: ' + p.highWaiting + '）\n' +
            'メッセージ処理待ち: **' + p.pending + '**\n' +
            'VOICEVOX/Aivisは別キューで処理\n' +
            'VC再生待ち: **' + a.queued + '**\n' +
            'キャッシュ: 同じ文章・声・速度・音量なら再生成しません。',
          ephemeral: true
        });
      } else if (action === 'library') return showLibrary(interaction, '', false, false);
      else if (action === 'favorites') return showLibrary(interaction, '', true, false);
      else if (action === 'search') return interaction.showModal(searchModal());
      else if (action === 'setchannel') {
        if (!isAdmin(interaction)) {
          return interaction.reply({ content: '読み上げ対象チャンネルの変更は管理者のみ可能です。', ephemeral: true });
        }
        const session = await createChannelSession(interaction, 'source');
        return interaction.reply(Object.assign({}, channelPickerPayload(session), { ephemeral: true }));
      }
      else if (action === 'speeddown' || action === 'speedup') {
        const g = guildSettings(interaction.guildId);
        const next = Math.max(0.5, Math.min(2, Number(g.speed) + (action === 'speedup' ? 0.1 : -0.1)));
        patchGuild(interaction.guildId, { speed: Number(next.toFixed(2)) });
      } else if (action === 'voldown' || action === 'volup') {
        const g = guildSettings(interaction.guildId);
        const next = Math.max(0.1, Math.min(2, Number(g.volume) + (action === 'volup' ? 0.1 : -0.1)));
        patchGuild(interaction.guildId, { volume: Number(next.toFixed(2)) });
      } else if (action === 'admin') {
        if (!isAdmin(interaction)) return interaction.reply({ content: '管理者だけが開けます。', ephemeral: true });
        return interaction.reply(Object.assign({}, adminPanel(interaction.guildId), { ephemeral: true }));
      }

      await refreshPanel(interaction.guild);
      return interaction.update(controlPanel(interaction.guildId));
    }

    if (interaction.customId.startsWith('admin:')) {
      if (!isAdmin(interaction)) return interaction.reply({ content: '管理者だけが使えます。', ephemeral: true });
      const action = interaction.customId.split(':')[1];

      if (action === 'refreshvoices') {
        await interaction.deferReply({ ephemeral: true });
        const result = await discoverAll();
        const lines = result.length ? result.map(x => x.ok ? '✅ ' + x.engine + ': ' + x.count + 'ボイス' : '❌ ' + x.engine + ': ' + x.error) : ['音声エンジンが未設定です。'];
        return interaction.editReply(lines.join('\n'));
      }

      if (action === 'dictadd') return interaction.showModal(dictAddModal());
      if (action === 'dictremove') return interaction.showModal(dictRemoveModal());

      if (action === 'dictlist') {
        const rows = Object.entries(dictFor(interaction.guildId));
        const stats = dictionaryStats();
        const header = '📚 **読み上げ辞書**\n標準辞書：' + stats.entries + '件＋笑い・拍手のルール\n個別登録を優先します。黒い砂漠の職略称は文脈に合わせて読みます。\n\n**このサーバーの個別登録**\n';
        const lines = rows.map(x => '• **' + x[0] + '** → ' + x[1]);
        let txt = rows.length ? '' : '個別登録はありません。標準辞書は有効です。';
        let shown = 0;
        for (const line of lines) {
          if (header.length + txt.length + line.length > 1800) break;
          txt += line + '\n';
          shown++;
        }
        if (shown < rows.length) txt += 'ほか ' + (rows.length - shown) + ' 件';
        return interaction.reply({ content: header + txt, ephemeral: true });
      }

      if (action === 'duckdown' || action === 'duckup') {
        const currentDuck = guildDuckVolume(interaction.guildId);
        const next = Math.max(0.1, Math.min(1, currentDuck + (action === 'duckup' ? 0.1 : -0.1)));
        patchGuild(interaction.guildId, { duck_volume: Number(next.toFixed(2)) });
        applyDuckState(interaction.guildId);
        return interaction.update(adminPanel(interaction.guildId));
      }

      if (action === 'movepanel') {
        const session = await createChannelSession(interaction, 'panel');
        return interaction.reply(Object.assign({}, channelPickerPayload(session), { ephemeral: true }));
      }

      return;
    }

    if (interaction.customId.startsWith('voice:')) {
      const parts = interaction.customId.split(':');
      const session = sessions.get(parts[1]);
      const action = parts[2];

      if (!session || session.userId !== interaction.user.id || session.guildId !== interaction.guildId) {
        return interaction.reply(Object.assign(
          { content: 'このボイス画面は期限切れです。メインパネルから開き直してください。', ephemeral: true },
          controlPanel(interaction.guildId)
        ));
      }

      if (!session.items.length) return interaction.update(libraryCard(session));

      const voice = session.items[session.index];

      if (action === 'prev') session.index = (session.index - 1 + session.items.length) % session.items.length;
      else if (action === 'next') session.index = (session.index + 1) % session.items.length;
      else if (action === 'select') {
        patchUser(interaction.guildId, interaction.user.id, { voice_id: voice.id });
      } else if (action === 'fav') toggleFavorite(interaction.guildId, interaction.user.id, voice.id);
      else if (action === 'search') return interaction.showModal(searchModal());
      else if (action === 'all') return showLibrary(interaction, '', false, true);
      else if (action === 'favorites') return showLibrary(interaction, '', true, true);
      else if (action === 'preview' || action === 'file') {
        await interaction.deferReply({ ephemeral: true });
        try {
          await previewVoice(interaction, voice, action === 'file');
          if (action === 'preview') {
            await interaction.editReply('🔊 **' + voice.name + (voice.style ? ' / ' + voice.style : '') + '** をVCで試聴しています。');
          } else {
            await interaction.deleteReply().catch(() => {});
          }
        } catch (e) {
          await interaction.editReply('⚠️ ' + (e.message || '試聴できませんでした。'));
        }
        return;
      }

      return interaction.update(libraryCard(session));
    }
  } catch (e) {
    console.error('Interaction error:', e);
    const content = '⚠️ ' + (e.message || 'エラーが発生しました。');
    if (interaction.deferred || interaction.replied) {
      try { await interaction.followUp({ content, ephemeral: true }); } catch {}
    } else {
      try { await interaction.reply({ content, ephemeral: true }); } catch {}
    }
  }
});

async function announceVoiceJoin(member, channel) {
  if (!member || !channel || member.user.bot) return;
  if (connectedChannelId(member.guild.id) !== channel.id) return;

  const p = effectivePrefs(member.guild.id, member.id);
  if (!p.voice_id || !getVoice(p.voice_id)) return;

  // VC入室通知ではギルド識別タグを読み上げない。
  const name = speakerName(member)
    .replace(/[（(]\s*(?:VG|EG)\s*[)）]/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim() || 'ユーザー';
  queueMessage(member.guild.id, p.voice_id, name + 'さんがVCに入室しました。', p.speed, p.volume);
}

client.on(Events.VoiceStateUpdate, async (oldState, newState) => {
  try {
    const guild = newState.guild || oldState.guild;
    const g = guildSettings(guild.id);
    if (g.auto_join === false) return;

    const member = newState.member || oldState.member;
    if (!member || member.user.bot) return;

    const joinedChannel = newState.channel;
    const leftChannel = oldState.channel;
    const currentId = connectedChannelId(guild.id);

    if (joinedChannel && joinedChannel.id !== oldState.channelId) {
      if (!currentId) {
        await connectChannel(joinedChannel);
        await refreshPanel(guild);
        await ensureSettingsLauncher(guild);
        await announceVoiceJoin(member, joinedChannel);
      } else if (currentId === joinedChannel.id) {
        await announceVoiceJoin(member, joinedChannel);
      } else {
        const current = guild.channels.cache.get(currentId);
        if (!current || humanMembers(current).length === 0) {
          await connectChannel(joinedChannel);
          await refreshPanel(guild);
          await ensureSettingsLauncher(guild);
          await announceVoiceJoin(member, joinedChannel);
        }
      }
    }

    if (leftChannel && leftChannel.id === currentId) {
      setTimeout(async () => {
        try {
          const current = guild.channels.cache.get(leftChannel.id);
          if (current && humanMembers(current).length > 0) return;

          const other = findOccupiedVoiceChannel(guild, leftChannel.id);
          if (other) await connectChannel(other);
          else disconnect(guild.id);

          await refreshPanel(guild);
        } catch (e) {
          console.error('Auto voice leave/move failed:', e);
        }
      }, 1200);
    }
  } catch (e) {
    console.error('Voice auto join failed:', e);
  }
});

client.on(Events.MessageCreate, message => {
  try {
    if (!message.guild || message.author.bot || !message.content.trim()) return;

    const g = guildSettings(message.guild.id);
    if (!g.tts_enabled) return;
    if (!g.source_channel_id || message.channel.id !== g.source_channel_id) return;
    if (!isConnected(message.guild.id)) return;

    const p = effectivePrefs(message.guild.id, message.author.id);
    if (!p.voice_id || !getVoice(p.voice_id)) return;

    const name = speakerName(message.member);
    const text = composeChatMessage({
      content: message.content,
      speaker: name,
      speakName: p.speak_name_prefix,
      dictionary: dictFor(message.guild.id),
      profile: process.env.TTS_READING_PROFILE || 'auto',
      maxLength: MAX_TEXT_CHARS
    });
    const accepted = queueMessage(message.guild.id, p.voice_id, text, p.speed, p.volume, { prepared: true });
    if (!accepted) console.warn('TTS queue rejected a message in guild ' + message.guild.id);
  } catch (e) {
    console.error('Message TTS error:', e);
  }
});

// ---------- 画面読み上げ(PCの screen_reader.py から文字を受け取る) ----------
const SCREEN_READER_SECRET = process.env.SCREEN_READER_SECRET || '';
const SCREEN_READER_VOICE = process.env.SCREEN_READER_VOICE || '';
const SCREEN_READER_MAX_BODY = 16 * 1024;

function screenReaderVoiceId(guildId) {
  const available = Object.values(state.voices).filter(v => v.enabled !== false);
  if (SCREEN_READER_VOICE) {
    // 「ずんだもん」または「ずんだもん/ノーマル」の形で指定できる
    const [name, style] = SCREEN_READER_VOICE.split('/').map(s => s.trim());
    const hit = available.find(v => v.name === name && (!style || v.style === style)) ||
      available.find(v => v.name === name);
    if (hit) return hit.id;
  }
  const g = guildSettings(guildId);
  if (g.voice_id && getVoice(g.voice_id)) return g.voice_id;
  const fast = available.find(v => v.engine_id === 'voicevox-fast') || available[0];
  return fast ? fast.id : null;
}

function screenReaderTargets(guildId) {
  if (guildId) return isConnected(guildId) ? [guildId] : [];
  return Array.from(audioStates.keys()).filter(id => isConnected(id));
}

function secretMatches(header) {
  if (!SCREEN_READER_SECRET) return false;
  const given = Buffer.from(String(header || '').replace(/^Bearer\s+/i, ''));
  const expected = Buffer.from(SCREEN_READER_SECRET);
  return given.length === expected.length && crypto.timingSafeEqual(given, expected);
}

function handleScreenReader(req, res) {
  const reply = (code, obj) => {
    res.writeHead(code, { 'content-type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify(obj));
  };
  if (!SCREEN_READER_SECRET) return reply(503, { ok: false, error: 'SCREEN_READER_SECRET が未設定です' });
  if (!secretMatches(req.headers.authorization)) return reply(401, { ok: false, error: '合言葉が違います' });

  let body = '';
  let tooLarge = false;
  req.setEncoding('utf8');
  req.on('data', chunk => {
    body += chunk;
    if (body.length > SCREEN_READER_MAX_BODY) { tooLarge = true; req.destroy(); }
  });
  req.on('end', () => {
    if (tooLarge) return reply(413, { ok: false, error: '文字が長すぎます' });
    let data;
    try { data = JSON.parse(body || '{}'); } catch { return reply(400, { ok: false, error: 'JSONが不正です' }); }

    const raw = String(data.text || '').trim();
    if (!raw) return reply(400, { ok: false, error: 'text が空です' });

    const targets = screenReaderTargets(data.guildId ? String(data.guildId) : null);
    if (!targets.length) return reply(409, { ok: false, error: 'BOTがボイスチャンネルに接続していません' });

    const results = [];
    for (const guildId of targets) {
      const voiceId = screenReaderVoiceId(guildId);
      if (!voiceId) { results.push({ guildId, ok: false, error: '声が見つかりません' }); continue; }
      const g = guildSettings(guildId);
      const text = composeChatMessage({
        content: raw,
        speakName: false,
        dictionary: dictFor(guildId),
        profile: process.env.TTS_READING_PROFILE || 'auto',
        maxLength: MAX_TEXT_CHARS
      });
      const ok = !!text && queueMessage(guildId, voiceId, text, Number(g.speed || 1), Number(g.volume || 1), { prepared: true });
      results.push({ guildId, ok });
    }
    console.log('[SCREEN] ' + raw.slice(0, 60) + ' -> ' + results.map(r => r.guildId + ':' + (r.ok ? 'ok' : 'ng')).join(','));
    reply(200, { ok: results.some(r => r.ok), results });
  });
}

const server = http.createServer((req, res) => {
  if (req.method === 'POST' && req.url === '/api/speak') {
    return handleScreenReader(req, res);
  }
  if (req.url === '/health') {
    const payload = {
      ok: true,
      discordConfigured: !!process.env.DISCORD_TOKEN,
      discordReady: client.isReady(),
      bot: client.user ? client.user.tag : null,
      engines: engines.map(e => e.label),
      voices: Object.keys(state.voices).length,
      readingDictionary: dictionaryStats()
    };
    res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
    return res.end(JSON.stringify(payload));
  }

  res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' });
  res.end('TTS Voice Library Bot is online.\n');
});

server.listen(PORT, '0.0.0.0', () => {
  console.log('Health server listening on :' + PORT);
  const stats = dictionaryStats();
  console.log('[READINGS] version=' + stats.version + ' entries=' + stats.entries + ' profile=' + (process.env.TTS_READING_PROFILE || 'auto'));
});

if (process.env.DISCORD_TOKEN) {
  client.login(process.env.DISCORD_TOKEN).catch(e => {
    console.error('Discord login failed:', e);
  });
} else {
  console.warn('DISCORD_TOKEN is not set. Health server is online; Discord bot is waiting for configuration.');
}
