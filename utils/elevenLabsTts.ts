/**
 * ElevenLabs TTS 适配器。
 *
 * 第一阶段沿用 SullyOS 现有的「拿到完整 Blob 后播放 + IndexedDB 缓存」契约，
 * 因而聊天、见面、电话无需引入第二套 PCM 播放器。浏览器走同源 /api 或主代理
 * Worker，Capacitor 原生端直连官方接口；三条路径的请求体完全一致。
 */
import { Capacitor, CapacitorHttp } from '@capacitor/core';
import type { APIConfig, CharacterProfile, ElevenLabsAccountPreset } from '../types';
import { normalizeApiKey } from './minimaxApiKey';
import { hashTtsParams, getCachedTts, saveCachedTts } from './ttsCache';
import type { TtsResult } from './minimaxTts';
import { normalizeVoiceTags } from './sanitize';
import { getProxyWorkerUrl } from './proxyWorker';
import { isStaticWebDeployment } from './staticWebDeployment';
import { notifyElevenLabsUsageChanged } from './elevenLabsSubscription';

export const DEFAULT_ELEVENLABS_MODEL = 'eleven_v4';
export const ELEVENLABS_OUTPUT_FORMAT = 'mp3_44100_128';

export const ELEVENLABS_MODEL_OPTIONS = [
  { value: 'eleven_v4', label: 'Eleven v4 —— 最高质量，角色演绎推荐' },
  { value: 'eleven_v4_turbo', label: 'Eleven v4 Turbo —— 低延迟，实时互动推荐' },
] as const;

const ELEVENLABS_V4_MODELS = new Set(['eleven_v4', 'eleven_v4_turbo']);

export const normalizeElevenLabsModel = (raw?: string | null): string => {
  const value = (raw || '').trim();
  return ELEVENLABS_V4_MODELS.has(value) ? value : DEFAULT_ELEVENLABS_MODEL;
};

export const isElevenLabsV4Model = (raw?: string | null): boolean =>
  ELEVENLABS_V4_MODELS.has(normalizeElevenLabsModel(raw));

export const isElevenLabsV4TurboModel = (raw?: string | null): boolean =>
  normalizeElevenLabsModel(raw) === 'eleven_v4_turbo';

/** 仅供兼容旧调用判断；旧 v3 配置在真正请求时会自动迁移到 v4。 */
export const isElevenLabsV3Model = (raw?: string | null): boolean =>
  (raw || '').trim() === 'eleven_v3';

export const ELEVENLABS_V4_VOICE_ACTING_GUIDE = `### ElevenLabs v4 语音表演规则

你写的是马上会被角色亲口说出来的台词，不是小说旁白。句子要口语化、有呼吸、有长短变化；不要写“她轻声说道”之类会被念出来的叙述。

Eleven v4 支持方括号 Audio Tags，而且比 v3 更擅长理解上下文和演绎。Audio Tags 不限固定枚举；例如 \`[laughs]\`、\`[soft intimate whisper]\`、\`[voice trembling, struggling to stay composed]\`、\`[wet kiss]\`、\`[急促喘息]\`。只要使用半角方括号 \`[...]\`，标签内容会原样交给 ElevenLabs；只在声音、情绪、距离或动作确实变化时使用，不要把剧情叙述塞进标签。

停顿优先靠逗号、句号、省略号、破折号和自然换行；确实需要明显沉默才用 \`[pause]\`。标签是演出指令，不要在标签外再复述动作。`;

export const getElevenLabsVoiceActingGuide = (_model?: string | null): string =>
  ELEVENLABS_V4_VOICE_ACTING_GUIDE;

const ELEVENLABS_CUE_ALIASES: Record<string, string> = {
  laugh: 'laughs', laughing: 'laughs', laughs: 'laughs', giggle: 'chuckles', giggles: 'chuckles',
  chuckle: 'chuckles', chuckling: 'chuckles', chuckles: 'chuckles',
  whisper: 'whispers', whispering: 'whispers', whispers: 'whispers',
  sigh: 'sighs', sighing: 'sighs', sighs: 'sighs', exhale: 'exhales', exhales: 'exhales',
  excited: 'excited', happy: 'excited', playful: 'mischievously', mischievous: 'mischievously',
  mischievously: 'mischievously', curious: 'curious', sarcastic: 'sarcastic',
  crying: 'crying', sobbing: 'crying', snort: 'snorts', snorts: 'snorts',
  pause: 'pause', 'short pause': 'short pause', 'long pause': 'long pause', break: 'pause',
  hesitate: 'hesitates', hesitates: 'hesitates', hesitant: 'hesitates',
  softly: 'softly', soft: 'softly', calm: 'softly', breathy: 'softly',
  angry: 'angry', sad: 'sad', nervous: 'nervously', nervously: 'nervously',
};

const normalizeElevenLabsCue = (raw: string): string => {
  const key = (raw || '').trim().toLowerCase().replace(/\s+/g, ' ');
  return ELEVENLABS_CUE_ALIASES[key] || '';
};

/** 支持粘贴纯 ID，也支持从常见 ElevenLabs 页面链接提取 voiceId。 */
export const normalizeElevenLabsVoiceId = (raw?: string | null): string => {
  const value = (raw || '').trim();
  if (!value) return '';
  try {
    const parsed = new URL(value);
    const queryId = parsed.searchParams.get('voiceId') || parsed.searchParams.get('voice_id');
    if (queryId) return queryId.trim();
    const voicePath = parsed.pathname.match(/\/(?:voices?|voice-library)\/([A-Za-z0-9_-]{8,64})(?:\/|$)/i);
    if (voicePath) return voicePath[1];
    return '';
  } catch {
    // 纯 ID 不是 URL，继续走下面的容错提取。
  }
  const embedded = value.match(/(?:voiceId|voice_id)[=/:]([A-Za-z0-9_-]{8,64})/i);
  if (embedded) return embedded[1];
  return value.split(/[?#\s]/)[0];
};

export const ELEVENLABS_LEGACY_PRESET_ID = 'elevenlabs-default';

const normalizeElevenLabsAccountPreset = (preset: ElevenLabsAccountPreset): ElevenLabsAccountPreset | null => {
  const id = String(preset?.id || '').trim();
  if (!id) return null;
  const characterVoiceIds = Object.fromEntries(
    Object.entries(preset.characterVoiceIds || {})
      .map(([charId, voiceId]) => [String(charId || '').trim(), normalizeElevenLabsVoiceId(voiceId)] as const)
      .filter(([charId, voiceId]) => !!charId && !!voiceId),
  );
  const userVoiceId = normalizeElevenLabsVoiceId(preset.userVoiceId);
  const narratorVoiceId = normalizeElevenLabsVoiceId(preset.narratorVoiceId);
  const npcMaleVoiceId = normalizeElevenLabsVoiceId(preset.npcMaleVoiceId);
  const npcFemaleVoiceId = normalizeElevenLabsVoiceId(preset.npcFemaleVoiceId);
  return {
    id,
    name: String(preset.name || '').trim() || '未命名账号',
    apiKey: normalizeApiKey(preset.apiKey || ''),
    ...(userVoiceId ? { userVoiceId } : {}),
    ...(Object.keys(characterVoiceIds).length ? { characterVoiceIds } : {}),
    ...(narratorVoiceId ? { narratorVoiceId } : {}),
    ...(npcMaleVoiceId ? { npcMaleVoiceId } : {}),
    ...(npcFemaleVoiceId ? { npcFemaleVoiceId } : {}),
    ...(preset.legacyVoiceFallback === true ? { legacyVoiceFallback: true } : {}),
  };
};

export const getElevenLabsAccountPresets = (apiConfig: APIConfig): ElevenLabsAccountPreset[] => {
  const saved = Array.isArray(apiConfig.elevenLabsAccountPresets)
    ? apiConfig.elevenLabsAccountPresets
        .map(normalizeElevenLabsAccountPreset)
        .filter((preset): preset is ElevenLabsAccountPreset => !!preset)
    : [];
  if (saved.length) return saved;

  const legacyKey = normalizeApiKey(apiConfig.elevenLabsApiKey || '');
  if (!legacyKey) return [];
  return [{
    id: ELEVENLABS_LEGACY_PRESET_ID,
    name: '默认账号',
    apiKey: legacyKey,
    legacyVoiceFallback: true,
  }];
};

export const getActiveElevenLabsAccountPreset = (apiConfig: APIConfig): ElevenLabsAccountPreset | null => {
  const presets = getElevenLabsAccountPresets(apiConfig);
  if (!presets.length) return null;
  const activeId = String(apiConfig.activeElevenLabsAccountPresetId || '').trim();
  return presets.find(preset => preset.id === activeId) || presets[0];
};

export const resolveElevenLabsApiKey = (apiConfig: APIConfig): string => {
  const preset = getActiveElevenLabsAccountPreset(apiConfig);
  return preset ? normalizeApiKey(preset.apiKey || '') : normalizeApiKey(apiConfig.elevenLabsApiKey || '');
};

export const resolveElevenLabsNarratorVoiceId = (
  apiConfig: APIConfig,
  legacyNarratorVoiceId?: string | null,
): string => {
  const preset = getActiveElevenLabsAccountPreset(apiConfig);
  if (preset) {
    const voiceId = normalizeElevenLabsVoiceId(preset.narratorVoiceId);
    if (voiceId) return voiceId;
    if (preset.legacyVoiceFallback !== true) return '';
  }
  return normalizeElevenLabsVoiceId(legacyNarratorVoiceId);
};

export const resolveElevenLabsNpcVoiceId = (
  apiConfig: APIConfig,
  gender?: 'male' | 'female' | null,
): string => {
  const preset = getActiveElevenLabsAccountPreset(apiConfig);
  if (!preset) return '';
  if (gender === 'female') return normalizeElevenLabsVoiceId(preset.npcFemaleVoiceId);
  if (gender === 'male') return normalizeElevenLabsVoiceId(preset.npcMaleVoiceId);
  // 旧记录没有性别标签时也不要把 NPC 整句丢掉：优先男声，其次女声。
  return normalizeElevenLabsVoiceId(preset.npcMaleVoiceId)
    || normalizeElevenLabsVoiceId(preset.npcFemaleVoiceId);
};

export const resolveElevenLabsVoiceIdForTarget = (
  char: CharacterProfile,
  apiConfig: APIConfig,
): string => {
  const preset = getActiveElevenLabsAccountPreset(apiConfig);
  if (preset) {
    const bound = char.id === '__sully_user_voice__'
      ? preset.userVoiceId
      : preset.characterVoiceIds?.[char.id];
    const voiceId = normalizeElevenLabsVoiceId(bound);
    if (voiceId) return voiceId;
    // 只有从旧版自动生成的第一条预设允许回退旧字段，避免新账号误用另一个账号的 Voice ID。
    if (preset.legacyVoiceFallback !== true) return '';
  }
  return normalizeElevenLabsVoiceId(char.voiceProfile?.elevenLabsVoiceId);
};

export const resolveElevenLabsModel = (apiConfig: APIConfig): string =>
  normalizeElevenLabsModel(apiConfig.elevenLabsModel);

const extractVoiceBody = (raw: string): string => {
  const normalized = normalizeVoiceTags(raw || '');
  const voiceTag = normalized.match(/<[语語]音[^>]*>([\s\S]*?)<\/\s*[语語]音\s*>/);
  return voiceTag ? voiceTag[1] : normalized;
};

/**
 * ElevenLabs v4 专属文本清洗：单层 [...] Audio Tags 原样透传，隐藏 SullyOS 自己的控制词。
 */
export const cleanTextForTtsElevenLabs = (raw: string, model?: string | null): string => {
  const supportsAudioTags = isElevenLabsV4Model(model);
  const text = extractVoiceBody(raw).replace(/\[\[.*?\]\]/g, '')
    .split(/(\[[^\[\]]*\])/g)
    .map(part => {
      if (/^\[[^\[\]]*\]$/.test(part)) return supportsAudioTags ? part : '';
      return part
        .replace(/%%BILINGUAL%%[\s\S]*/i, '')
        .replace(/<字幕>[\s\S]*?<\/字幕>/g, '')
        .replace(/<#\s*[\d.]+\s*#>/g, '')
        // 兼容旧的已知英文声音标签；其他半角/全角括注不擅自丢弃，交给当前模型处理。
        .replace(/\(([^)]{1,60})\)/g, (match, inner: string) => {
          const cue = normalizeElevenLabsCue(inner);
          return supportsAudioTags && cue ? '[' + cue + ']' : match;
        })
        .replace(/\n{2,}/g, supportsAudioTags ? ' [pause] ' : '……')
        .replace(/\n+/g, ' ').replace(/\s+/g, ' ')
        .replace(/\s+([，。！？、；：,.!?…])/g, '$1');
    }).join('').trim();
  return text;
};

export const stripElevenLabsMarkupForDisplay = (text?: string | null): string => {
  if (!text) return '';
  return text
    .replace(/<#\s*[\d.]+\s*#>/g, '')
    .replace(/\[[^\[\]]*\]/g, '')
    .replace(/\(([^)]{1,60})\)/g, (match, inner: string) => normalizeElevenLabsCue(inner) ? '' : match)
    .replace(/[ \t]{2,}/g, ' ')
    .replace(/[ \t]+([，。！？、；：,.!?…])/g, '$1')
    .replace(/[ \t]*\n[ \t]*/g, '\n')
    .trim();
};

const clamp = (value: unknown, fallback: number, min: number, max: number): number => {
  const numeric = Number(value);
  return Number.isFinite(numeric) ? Math.max(min, Math.min(max, numeric)) : fallback;
};

const EMOTION_TO_ELEVENLABS_CUE: Record<string, string> = {
  happy: 'excited', sad: 'sad', angry: 'angry', fearful: 'nervously',
  disgusted: 'sarcastic', surprised: 'curious', calm: 'softly', fluent: 'softly',
};

export interface ElevenLabsRequestBody {
  text: string;
  model_id: string;
  language_code?: string;
  voice_settings: {
    stability: number;
    similarity_boost: number;
  };
}

export const buildElevenLabsRequestBody = (
  text: string,
  _char: CharacterProfile,
  apiConfig: APIConfig,
  options?: { languageBoost?: string; emotion?: string },
): ElevenLabsRequestBody => {
  const model = resolveElevenLabsModel(apiConfig);
  const languageCode = (options?.languageBoost || '').trim().toLowerCase();
  let spoken = cleanTextForTtsElevenLabs(text, model);
  const emotionCue = options?.emotion ? EMOTION_TO_ELEVENLABS_CUE[options.emotion.toLowerCase()] : '';
  if (emotionCue && !/\[[^\]]+\]/.test(spoken)) {
    spoken = `[${emotionCue}] ${spoken}`;
  }
  return {
    text: spoken,
    model_id: model,
    ...(/^[a-z]{2,3}$/.test(languageCode) ? { language_code: languageCode } : {}),
    voice_settings: {
      stability: clamp(apiConfig.elevenLabsStability, 0.5, 0, 1),
      similarity_boost: clamp(apiConfig.elevenLabsSimilarityBoost, 0.8, 0, 1),
    },
  };
};

const isNative = (): boolean => {
  try { return Capacitor.isNativePlatform(); } catch { return false; }
};

const useStaticWorker = (): boolean => {
  if (typeof window === 'undefined') return false;
  return isStaticWebDeployment(window.location.protocol, window.location.hostname);
};

const base64ToBytes = (base64: string): Uint8Array<ArrayBuffer> => {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return bytes;
};

const base64ToBlob = (base64: string, mime = 'audio/mpeg'): Blob =>
  new Blob([base64ToBytes(base64)], { type: mime });

const elevenLabsFetchTurboAudio = async (
  voiceId: string,
  apiKey: string,
  payload: ElevenLabsRequestBody,
): Promise<Blob> => {
  if (typeof WebSocket === 'undefined') throw new Error('当前环境不支持 ElevenLabs v4 Turbo WebSocket');

  const params = new URLSearchParams({
    model_id: 'eleven_v4_turbo',
    output_format: ELEVENLABS_OUTPUT_FORMAT,
  });
  if (payload.language_code) params.set('language_code', payload.language_code);

  return await new Promise<Blob>((resolve, reject) => {
    const ws = new WebSocket(`wss://api.elevenlabs.io/v1/text-to-dialogue/stream-input?${params.toString()}`);
    const chunks: Uint8Array<ArrayBuffer>[] = [];
    let settled = false;
    const timeoutId = setTimeout(() => {
      if (settled) return;
      settled = true;
      try { ws.close(); } catch { /* ignore */ }
      reject(new Error('ElevenLabs v4 Turbo 合成超时'));
    }, 45_000);

    const finish = (error?: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeoutId);
      try { ws.close(); } catch { /* ignore */ }
      if (error) return reject(error);
      const blob = new Blob(chunks, { type: 'audio/mpeg' });
      if (!blob.size) return reject(new Error('ElevenLabs v4 Turbo 返回了空音频'));
      resolve(blob);
    };

    ws.onopen = () => {
      ws.send(JSON.stringify({
        voices: [voiceId],
        xi_api_key: apiKey,
        voice_settings: payload.voice_settings,
      }));
      ws.send(JSON.stringify({
        inputs: [{ text: payload.text, voice_id: voiceId, new_turn: false }],
      }));
      ws.send(JSON.stringify({ close_socket: true }));
    };

    ws.onmessage = (event) => {
      let message: any;
      try { message = JSON.parse(String(event.data || '')); } catch { return; }
      if (message?.error) {
        finish(new Error(friendlyElevenLabsError(null, message, apiKey)));
        return;
      }
      if (typeof message?.audio === 'string' && message.audio) chunks.push(base64ToBytes(message.audio));
      if (message?.is_final === true) finish();
    };

    ws.onerror = () => finish(new Error('ElevenLabs v4 Turbo WebSocket 连接失败'));
    ws.onclose = () => {
      if (!settled) {
        if (chunks.length) finish();
        else finish(new Error('ElevenLabs v4 Turbo 连接已关闭，但没有返回音频'));
      }
    };
  });
};

/** 中文解释以官方错误代码为准，不根据 HTTP 403 猜测具体原因。 */
const ELEVENLABS_ERROR_ZH: Readonly<Record<string, string>> = {
  content_against_policy: '语音文本可能违反 ElevenLabs 服务条款，已被内容审核拦截。',
  invalid_api_key: 'API Key 无效。',
  missing_api_key: '请求未提供 API Key。',
  invalid_authorization_header: '身份验证请求头格式无效。',
  unauthorized: '请求未通过身份验证。',
  sign_in_required: '此操作需要登录。',
  forbidden: '服务端拒绝访问。',
  insufficient_permissions: '当前账号或 Key 缺少此操作的权限。',
  workspace_access_denied: '无权访问该工作区。',
  feature_not_available: '当前订阅套餐不支持此功能。',
  subscription_required: '此功能需要付费订阅。',
  voice_access_denied: '当前账号无权使用此音色。',
  voice_not_found: '指定的音色不存在。',
  invalid_voice_id: '音色 ID 格式无效。',
  model_access_denied: '当前账号无权使用此模型。',
  model_not_found: '指定的语音模型不存在。',
  unsupported_model: '当前模型不支持此操作。',
  quota_exceeded: '请求超出账号的可用额度。',
  insufficient_credits: '账号可用额度不足。',
  payment_required: '账号额度不足或需要付款。',
  text_too_long: '待合成文本超出长度限制。',
  max_character_limit_exceeded: '待合成文本超出字符数限制。',
  text_too_short: '待合成文本太短。',
  empty_text: '待合成文本为空。',
  invalid_text: '待合成文本存在无效字符或格式。',
  invalid_parameters: '请求中存在无效参数。',
  missing_required_field: '请求缺少必填参数。',
  invalid_voice_settings: '音色设置参数无效。',
  invalid_output_format: '不支持指定的音频输出格式。',
  invalid_audio: '音频无效或已损坏。',
  invalid_audio_format: '不支持指定的音频格式。',
  bad_request: '服务端无法理解此请求。',
  malformed_json: '请求数据格式不正确。',
  invalid_content_type: '请求内容类型无效。',
  request_too_large: '请求数据超出大小限制。',
  rate_limit_exceeded: '请求频率超出限制。',
  concurrent_limit_exceeded: '同时生成的请求数超过并发限制。',
  too_many_concurrent_requests: '同时生成的请求数超过并发限制。',
  concurrent_limit: '同时生成的请求数超过并发限制。',
  system_busy: 'ElevenLabs 服务繁忙。',
  internal_error: 'ElevenLabs 服务端发生内部错误。',
  service_unavailable: 'ElevenLabs 服务暂时不可用。',
  maintenance: 'ElevenLabs 正在维护。',
  validation_error: '请求参数校验失败。',
  invalid_request: '请求格式或参数不正确。',
  authentication_error: '身份验证失败。',
  authorization_error: '服务端拒绝授权。',
  not_found: '请求的资源不存在。',
  conflict: '请求与当前资源状态冲突。',
  rate_limit_error: '请求受到频率或并发限制。',
};

const getElevenLabsErrorZh = (code: string, message: string, type: string): string => {
  const lookup = (key: string): string => Object.prototype.hasOwnProperty.call(ELEVENLABS_ERROR_ZH, key)
    ? ELEVENLABS_ERROR_ZH[key] : '';
  const normalized = code.toLowerCase();
  const original = message.toLowerCase();
  let translated = lookup(normalized) || lookup(original) || lookup(type.toLowerCase());
  if (!translated && /may violate our terms of service and has been blocked/i.test(message)) {
    translated = ELEVENLABS_ERROR_ZH.content_against_policy;
  }
  if (!translated && /[\u3400-\u9fff]/.test(message)) return message;
  if (translated && /partially refunded/i.test(message)) translated += '本次请求仅退还了部分额度。';
  return translated;
};

/** Keep the upstream error code and message; an HTTP status alone cannot explain a rejection. */
export const friendlyElevenLabsError = (status: number | null, raw: unknown, apiKey = ''): string => {
  let detail: unknown = raw;
  if (typeof detail === 'string') {
    const body = detail.trim();
    try {
      detail = JSON.parse(body);
    } catch {
      // Capacitor's blob response can carry a base64-encoded JSON error.
      if (body && /^[A-Za-z0-9+/]+={0,2}$/.test(body) && body.length % 4 === 0) {
        try {
          detail = JSON.parse(new TextDecoder().decode(base64ToBytes(body)));
        } catch { detail = body; }
      } else {
        detail = body;
      }
    }
  }
  const record = detail && typeof detail === 'object' ? detail as Record<string, unknown> : null;
  const upstream = record?.detail ?? record?.error ?? detail;
  const fields = upstream && typeof upstream === 'object' ? upstream as Record<string, unknown> : null;
  const code = typeof fields?.code === 'string' ? fields.code : typeof fields?.status === 'string' ? fields.status : '';
  const type = typeof fields?.type === 'string' ? fields.type : '';
  const message = typeof fields?.message === 'string' ? fields.message : '';
  let reason = [code, message].filter(Boolean).join('：');
  if (!reason && upstream != null) {
    reason = typeof upstream === 'string' ? upstream.trim() : JSON.stringify(upstream);
  }
  const translated = getElevenLabsErrorZh(code, message || (typeof upstream === 'string' ? upstream : ''), type);
  const summary = translated || (reason ? '服务端返回了未收录的错误，具体原因见原始报错。' : '服务端未返回具体错误原因');
  const requestId = typeof fields?.request_id === 'string' ? '；请求编号：' + fields.request_id : '';
  const param = typeof fields?.param === 'string' ? '；相关参数：' + fields.param : '';
  const statusLabel = status === null ? '' : ' (HTTP ' + status + ')';
  const original = reason && reason !== summary ? '（原始报错：' + reason + '）' : '';
  const result = 'ElevenLabs 语音合成失败' + statusLabel + '：' + summary + param + requestId + original;
  return apiKey ? result.split(apiKey).join('[已隐藏 Key]') : result;
};

const elevenLabsFetchAudio = async (
  voiceId: string,
  apiKey: string,
  payload: ElevenLabsRequestBody,
): Promise<Blob> => {
  if (isElevenLabsV4TurboModel(payload.model_id)) {
    return elevenLabsFetchTurboAudio(voiceId, apiKey, payload);
  }
  const query = `voice_id=${encodeURIComponent(voiceId)}&output_format=${encodeURIComponent(ELEVENLABS_OUTPUT_FORMAT)}`;
  if (isNative()) {
    const response = await CapacitorHttp.request({
      url: `https://api.elevenlabs.io/v1/text-to-speech/${encodeURIComponent(voiceId)}/stream?output_format=${encodeURIComponent(ELEVENLABS_OUTPUT_FORMAT)}`,
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'xi-api-key': apiKey },
      data: payload,
      responseType: 'blob',
    });
    if (response.status < 200 || response.status >= 300) {
      throw new Error(friendlyElevenLabsError(response.status, response.data, apiKey));
    }
    const blob = base64ToBlob(String(response.data || ''));
    if (!blob.size) throw new Error('ElevenLabs 返回了空音频');
    return blob;
  }

  const url = useStaticWorker()
    ? `${getProxyWorkerUrl()}/elevenlabs/tts?${query}`
    : `/api/elevenlabs/tts?${query}`;
  const response = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'xi-api-key': apiKey },
    body: JSON.stringify(payload),
  });
  if (!response.ok) {
    let detail = '';
    try { detail = await response.text(); } catch { /* ignore */ }
    throw new Error(friendlyElevenLabsError(response.status, detail, apiKey));
  }
  const blob = await response.blob();
  if (!blob.size) throw new Error('ElevenLabs 返回了空音频');
  return blob;
};

export async function synthesizeSpeechElevenLabsDetailed(
  text: string,
  char: CharacterProfile,
  apiConfig: APIConfig,
  options?: { languageBoost?: string; groupId?: string; emotion?: string; forceRefresh?: boolean },
): Promise<TtsResult> {
  const apiKey = resolveElevenLabsApiKey(apiConfig);
  if (!apiKey) throw new Error('缺少 ElevenLabs API Key');
  const voiceId = resolveElevenLabsVoiceIdForTarget(char, apiConfig);
  if (!voiceId) throw new Error('角色未配置 ElevenLabs Voice ID');

  const payload = buildElevenLabsRequestBody(text, char, apiConfig, options);
  if (!payload.text) throw new Error('ElevenLabs TTS 文本为空');

  const cacheKey = hashTtsParams({
    kind: 'elevenlabs-tts',
    voice_id: voiceId,
    output_format: ELEVENLABS_OUTPUT_FORMAT,
    ...payload,
  });
  const cached = options?.forceRefresh ? null : await getCachedTts(cacheKey);
  if (cached) return { url: URL.createObjectURL(cached), blob: cached };

  console.log('[elevenlabs] TTS', {
    model: payload.model_id,
    voice_id_suffix: voiceId.slice(-4),
    text_length: payload.text.length,
    language_code: payload.language_code || 'auto',
  });
  const blob = await elevenLabsFetchAudio(voiceId, apiKey, payload);
  notifyElevenLabsUsageChanged(getActiveElevenLabsAccountPreset(apiConfig)?.id || ELEVENLABS_LEGACY_PRESET_ID);
  saveCachedTts(cacheKey, blob).catch(() => { /* cache failure must not block playback */ });
  return { url: URL.createObjectURL(blob), blob };
}

export async function synthesizeSpeechElevenLabs(
  text: string,
  char: CharacterProfile,
  apiConfig: APIConfig,
  options?: { languageBoost?: string; groupId?: string; emotion?: string },
): Promise<string> {
  const { url } = await synthesizeSpeechElevenLabsDetailed(text, char, apiConfig, options);
  return url;
}
