import { describe, expect, it } from 'vitest';
import type { APIConfig, CharacterProfile } from '../types';
import {
  buildElevenLabsRequestBody,
  friendlyElevenLabsError,
  cleanTextForTtsElevenLabs,
  ELEVENLABS_LEGACY_PRESET_ID,
  getActiveElevenLabsAccountPreset,
  getElevenLabsAccountPresets,
  getElevenLabsVoiceActingGuide,
  normalizeElevenLabsModel,
  normalizeElevenLabsVoiceId,
  resolveElevenLabsApiKey,
  resolveElevenLabsNarratorVoiceId,
  resolveElevenLabsNpcVoiceId,
  resolveElevenLabsVoiceIdForTarget,
  stripElevenLabsMarkupForDisplay,
} from './elevenLabsTts';
import { normalizeTtsProvider } from './ttsProvider';

const character = {
  id: 'char-1',
  name: '测试角色',
  avatar: '',
  description: '',
  systemPrompt: '',
  memories: [],
  voiceProfile: {
    elevenLabsVoiceId: '21m00Tcm4TlvDq8ikWAM',
    speed: 1.1,
    elevenLabsSpeed: 0.85,
  },
} as CharacterProfile;

describe('ElevenLabs voice id', () => {
  it('accepts a raw id and extracts ids from common links', () => {
    expect(normalizeElevenLabsVoiceId('21m00Tcm4TlvDq8ikWAM')).toBe('21m00Tcm4TlvDq8ikWAM');
    expect(normalizeElevenLabsVoiceId('https://elevenlabs.io/app/voice-library?voiceId=21m00Tcm4TlvDq8ikWAM'))
      .toBe('21m00Tcm4TlvDq8ikWAM');
    expect(normalizeElevenLabsVoiceId('https://elevenlabs.io/app/voice-library/21m00Tcm4TlvDq8ikWAM'))
      .toBe('21m00Tcm4TlvDq8ikWAM');
    expect(normalizeElevenLabsVoiceId('https://elevenlabs.io/app/settings')).toBe('');
  });
});

describe('ElevenLabs account presets', () => {
  const baseConfig: APIConfig = {
    baseUrl: '',
    apiKey: '',
    model: '',
    elevenLabsApiKey: 'legacy-key',
  };

  it('wraps old single-key config as a legacy default preset without breaking old voice ids', () => {
    const presets = getElevenLabsAccountPresets(baseConfig);
    expect(presets).toEqual([expect.objectContaining({
      id: ELEVENLABS_LEGACY_PRESET_ID,
      name: '默认账号',
      apiKey: 'legacy-key',
      legacyVoiceFallback: true,
    })]);
    expect(resolveElevenLabsApiKey(baseConfig)).toBe('legacy-key');
    expect(resolveElevenLabsVoiceIdForTarget(character, baseConfig)).toBe('21m00Tcm4TlvDq8ikWAM');
  });

  it('switches Key + character/user/narrator/NPC Voice ID as one account preset', () => {
    const config: APIConfig = {
      ...baseConfig,
      elevenLabsAccountPresets: [
        {
          id: 'account-a',
          name: '主号',
          apiKey: 'key-a',
          userVoiceId: 'user-a',
          narratorVoiceId: 'narrator-a',
          npcMaleVoiceId: 'npc-male-a',
          npcFemaleVoiceId: 'npc-female-a',
          characterVoiceIds: { 'char-1': 'char-a' },
        },
        {
          id: 'account-b',
          name: '备用号',
          apiKey: 'key-b',
          userVoiceId: 'user-b',
          narratorVoiceId: 'narrator-b',
          npcMaleVoiceId: 'npc-male-b',
          npcFemaleVoiceId: 'npc-female-b',
          characterVoiceIds: { 'char-1': 'char-b' },
        },
      ],
      activeElevenLabsAccountPresetId: 'account-b',
    };
    expect(getActiveElevenLabsAccountPreset(config)?.name).toBe('备用号');
    expect(resolveElevenLabsApiKey(config)).toBe('key-b');
    expect(resolveElevenLabsVoiceIdForTarget(character, config)).toBe('char-b');
    expect(resolveElevenLabsVoiceIdForTarget({
      ...character,
      id: '__sully_user_voice__',
    }, config)).toBe('user-b');
    expect(resolveElevenLabsNarratorVoiceId(config, 'legacy-narrator')).toBe('narrator-b');
    expect(resolveElevenLabsNpcVoiceId(config, 'male')).toBe('npc-male-b');
    expect(resolveElevenLabsNpcVoiceId(config, 'female')).toBe('npc-female-b');
    expect(resolveElevenLabsNpcVoiceId(config)).toBe('npc-male-b');
  });

  it('does not reuse a legacy Voice ID when a new account preset has no binding', () => {
    const config: APIConfig = {
      ...baseConfig,
      elevenLabsAccountPresets: [{
        id: 'fresh-account',
        name: '新账号',
        apiKey: 'fresh-key',
        characterVoiceIds: {},
      }],
      activeElevenLabsAccountPresetId: 'fresh-account',
    };
    expect(resolveElevenLabsVoiceIdForTarget(character, config)).toBe('');
    expect(resolveElevenLabsNarratorVoiceId(config, 'legacy-narrator')).toBe('');
    expect(resolveElevenLabsNpcVoiceId(config, 'male')).toBe('');
    expect(resolveElevenLabsNpcVoiceId(config, 'female')).toBe('');
  });

  it('keeps the old narrator Voice ID only while the default legacy preset is being migrated', () => {
    expect(resolveElevenLabsNarratorVoiceId(baseConfig, 'legacy-narrator')).toBe('legacy-narrator');
  });
});

describe('ElevenLabs v4 migration and text cleanup', () => {
  it('passes v4 square and round bracket contents through without alias conversion', () => {
    const text = '[laughs] 你好 (sigh) (breathy) (happy)';
    expect(cleanTextForTtsElevenLabs(`<语音>${text}</语音>`, 'eleven_v4')).toBe(text);
    expect(cleanTextForTtsElevenLabs(`<语音>${text}</语音>`, 'eleven_v4_turbo')).toBe(text);
  });

  it('preserves arbitrary half-width and full-width parentheses for v4 and Turbo', () => {
    const input = '(soft intimate whisper) 你好（轻声喘息）(普通括注)[pause]再说。';
    expect(cleanTextForTtsElevenLabs(input, 'eleven_v4')).toBe(input);
    expect(cleanTextForTtsElevenLabs(input, 'eleven_v4_turbo')).toBe(input);
  });

  it('passes every single-bracket v4 Audio Tag through verbatim', () => {
    expect(cleanTextForTtsElevenLabs(
      '<语音>[wet squeeze] 阿竹……[spank — sharp, loud crack]再来。[急促喘息]等等。[!!! / ???]好。</语音>',
      'eleven_v4',
    )).toBe('[wet squeeze] 阿竹……[spank — sharp, loud crack]再来。[急促喘息]等等。[!!! / ???]好。');
    expect(cleanTextForTtsElevenLabs('[short pause] 好。[long pause] 再说。', 'eleven_v4'))
      .toBe('[short pause] 好。[long pause] 再说。');
  });

  it('still strips SullyOS double-bracket control blocks before TTS', () => {
    expect(cleanTextForTtsElevenLabs('<语音>[[internal-control]][急促喘息]你好</语音>', 'eleven_v4'))
      .toBe('[急促喘息]你好');
  });

  it('migrates old saved model ids to v4 while preserving v4 Turbo', () => {
    expect(normalizeElevenLabsModel('eleven_v3')).toBe('eleven_v4');
    expect(normalizeElevenLabsModel('eleven_flash_v2_5')).toBe('eleven_v4');
    expect(normalizeElevenLabsModel('eleven_multilingual_v2')).toBe('eleven_v4');
    expect(normalizeElevenLabsModel('eleven_v4_turbo')).toBe('eleven_v4_turbo');
  });

  it('does not treat ordinary parentheses as ElevenLabs display markup', () => {
    expect(stripElevenLabsMarkupForDisplay('[whispers] 你好 (sigh)（备注）')).toBe('你好 (sigh)（备注）');
  });

  it('hides every single-bracket Audio Tag from ElevenLabs voice display', () => {
    expect(stripElevenLabsMarkupForDisplay('[whispers] 小声说 [第2章]')).toBe('小声说');
    expect(stripElevenLabsMarkupForDisplay('[spank — sharp, loud crack]阿竹……[急促喘息]等等。'))
      .toBe('阿竹……等等。');
  });
});

describe('ElevenLabs v4 request body', () => {
  it('only sends Stability + Similarity and keeps language selection', () => {
    const config: APIConfig = {
      baseUrl: '',
      apiKey: '',
      model: '',
      elevenLabsModel: 'eleven_v4',
      elevenLabsStability: 0.35,
      elevenLabsSimilarityBoost: 1.5,
      elevenLabsStyle: 0.9,
      elevenLabsUseSpeakerBoost: true,
    };
    const body = buildElevenLabsRequestBody('你好', character, config, { languageBoost: 'JA' });
    expect(body).toEqual({
      text: '你好',
      model_id: 'eleven_v4',
      language_code: 'ja',
      voice_settings: {
        stability: 0.35,
        similarity_boost: 1,
      },
    });
    expect(body.voice_settings).not.toHaveProperty('style');
    expect(body.voice_settings).not.toHaveProperty('speed');
    expect(body.voice_settings).not.toHaveProperty('use_speaker_boost');
  });

  it('supports v4 Cantonese codes and adds an emotion cue once', () => {
    const config = {
      baseUrl: '', apiKey: '', model: '',
      elevenLabsModel: 'eleven_v4_turbo',
      elevenLabsStability: 0.76,
    } as APIConfig;
    const body = buildElevenLabsRequestBody('真的？', character, config, { languageBoost: 'yue', emotion: 'surprised' });
    expect(body.model_id).toBe('eleven_v4_turbo');
    expect(body.language_code).toBe('yue');
    expect(body.voice_settings.stability).toBe(0.76);
    expect(body.text).toBe('[curious] 真的？');
  });
});

describe('ElevenLabs prompt and provider routing', () => {
  it('uses v4 Audio Tags guidance and recognizes the provider', () => {
    expect(getElevenLabsVoiceActingGuide('eleven_v4')).toContain('Audio Tags');
    expect(getElevenLabsVoiceActingGuide('eleven_v4_turbo')).toContain('ElevenLabs v4');
    expect(normalizeTtsProvider('elevenlabs')).toBe('elevenlabs');
  });
});

describe('ElevenLabs upstream error details', () => {
  const body = { detail: { status: 'voice_access_denied', message: 'Voice is unavailable for this account.' } };
  const expected = 'ElevenLabs 语音合成失败 (HTTP 403)：当前账号无权使用此音色。（原始报错：voice_access_denied：Voice is unavailable for this account.）';

  it('preserves the original status and message for native and web HTTP errors', () => {
    expect(friendlyElevenLabsError(403, body)).toBe(expected);
    expect(friendlyElevenLabsError(403, JSON.stringify(body))).toBe(expected);
    expect(friendlyElevenLabsError(403, btoa(JSON.stringify(body)))).toBe(expected);
  });

  it('preserves plain-text errors and does not invent a reason for an empty response', () => {
    expect(friendlyElevenLabsError(403, 'Access denied by upstream')).toContain('Access denied by upstream');
    expect(friendlyElevenLabsError(403, '')).toContain('服务端未返回具体错误原因');
    expect(friendlyElevenLabsError(429, { detail: { status: 'concurrent_limit', message: 'Too many concurrent requests' } })).toContain('concurrent_limit：Too many concurrent requests');
  });

  it('does not expose the API key in an upstream message', () => {
    expect(friendlyElevenLabsError(401, 'Rejected secret-test-key', 'secret-test-key')).not.toContain('secret-test-key');
  });
});

describe('ElevenLabs Chinese error descriptions', () => {
  it('explains moderation and partial refunds without inferring refunds from the code alone', () => {
    const message = 'The text you are trying to use may violate our Terms of Service and has been blocked. You have been partially refunded for this request.';
    const result = friendlyElevenLabsError(403, { detail: { status: 'content_against_policy', message } });
    expect(result).toContain('语音文本可能违反 ElevenLabs 服务条款，已被内容审核拦截。本次请求仅退还了部分额度。');
    expect(result).toContain(message);
    expect(friendlyElevenLabsError(403, { detail: { status: 'content_against_policy' } })).not.toContain('退还');
  });

  it('prefers the current code field and retains diagnostic metadata', () => {
    const result = friendlyElevenLabsError(400, { detail: {
      code: 'invalid_parameters', status: 'legacy_status', message: 'Invalid value',
      request_id: 'req123', param: 'stability',
    } });
    expect(result).toContain('请求中存在无效参数');
    expect(result).toContain('相关参数：stability');
    expect(result).toContain('请求编号：req123');
    expect(result).toContain('Invalid value');
  });

  it('keeps unknown errors without inventing a cause and supports WebSocket errors', () => {
    expect(friendlyElevenLabsError(403, { detail: { code: 'new_code', message: 'Unknown restriction' } }))
      .toContain('未收录的错误');
    expect(friendlyElevenLabsError(null, { error: { code: 'system_busy' } }))
      .toContain('ElevenLabs 服务繁忙');
    expect(friendlyElevenLabsError(null, { error: 'system_busy' })).not.toContain('HTTP null');
  });
});
