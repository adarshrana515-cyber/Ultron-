import 'dotenv/config';
import express from 'express';
import path from 'path';
import { fileURLToPath } from 'url';
import { GoogleGenAI } from '@google/genai';
import { evaluateExpression } from './src/utils/calculator';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const app = express();
app.use(express.json({ limit: '10mb' }));

const PRIMARY_GEMINI_MODEL = 'gemini-3-flash-preview';
const SECONDARY_GEMINI_MODEL = 'gemini-3.1-flash-lite';

let searchQuotaCooldownUntil = 0;

function createGeminiClient(apiVersion?: string): GoogleGenAI {
  return new GoogleGenAI({
    apiKey: process.env.GEMINI_API_KEY,
    ...(apiVersion ? { apiVersion } : {}),
    httpOptions: {
      headers: { 'User-Agent': 'aistudio-build' },
      retryOptions: { attempts: 1 },
      timeout: 15000,
    },
  });
}

function formatGeminiError(err: unknown): { status: number; message: string } {
  const errObj = err as { status?: number; statusCode?: number; body?: string; error?: unknown };
  const status = errObj?.status || errObj?.statusCode || 500;
  const rawMessage = err instanceof Error ? err.message : 'Gemini API request failed.';
  const rawBody = typeof errObj?.body === 'string' ? errObj.body : '';
  const combined = `${rawMessage} ${rawBody}`;

  if (combined.includes('API key not valid') || combined.includes('API_KEY_INVALID')) {
    return {
      status: status >= 400 ? status : 400,
      message: 'Invalid GEMINI_API_KEY. Please check your Gemini API key in AI Studio Secrets.',
    };
  }

  let parsedBodyMessage = '';
  if (rawBody) {
    try {
      const parsed = JSON.parse(rawBody);
      const first = Array.isArray(parsed) ? parsed[0] : parsed;
      parsedBodyMessage = first?.error?.message || first?.message || '';
    } catch {
      // ignore non-JSON body
    }
  }

  const finalMessage = parsedBodyMessage || rawMessage;
  if (status === 429) {
    return { status: 429, message: `Gemini API rate limit/quota error: ${finalMessage}` };
  }
  return { status: status >= 400 && status < 600 ? status : 500, message: finalMessage };
}

const WMO_WEATHER_LABELS: Record<number, string> = {
  0: 'Clear sky',
  1: 'Mainly clear',
  2: 'Partly cloudy',
  3: 'Overcast',
  45: 'Fog',
  48: 'Depositing rime fog',
  51: 'Light drizzle',
  53: 'Moderate drizzle',
  55: 'Dense drizzle',
  61: 'Slight rain',
  63: 'Moderate rain',
  65: 'Heavy rain',
  71: 'Slight snow',
  73: 'Moderate snow',
  75: 'Heavy snow',
  80: 'Slight rain showers',
  81: 'Moderate rain showers',
  82: 'Violent rain showers',
  95: 'Thunderstorm',
};

async function fetchLiveWeather(params: { city?: string; lat?: number; lon?: number }) {
  let latitude = params.lat;
  let longitude = params.lon;
  let resolvedLocation = params.city || 'Current Coordinates';

  if (params.city && (latitude === undefined || longitude === undefined)) {
    const geoUrl = `https://geocoding-api.open-meteo.com/v1/search?name=${encodeURIComponent(params.city)}&count=1&language=en&format=json`;
    const geoRes = await fetch(geoUrl);
    if (!geoRes.ok) {
      throw new Error(`Geocoding service returned ${geoRes.status}`);
    }
    const geoData = (await geoRes.json()) as {
      results?: Array<{ name: string; country?: string; admin1?: string; latitude: number; longitude: number }>;
    };
    const top = geoData.results?.[0];
    if (!top) {
      throw new Error(`Location "${params.city}" could not be resolved.`);
    }
    latitude = top.latitude;
    longitude = top.longitude;
    resolvedLocation = [top.name, top.admin1, top.country].filter(Boolean).join(', ');
  }

  if (latitude === undefined || longitude === undefined) {
    // Default fallback to New Delhi if no city or coordinates specified
    latitude = 28.6139;
    longitude = 77.209;
    resolvedLocation = 'New Delhi, India';
  }

  const forecastUrl =
    `https://api.open-meteo.com/v1/forecast?latitude=${latitude}&longitude=${longitude}` +
    `&current=temperature_2m,relative_humidity_2m,apparent_temperature,weather_code,wind_speed_10m` +
    `&daily=weather_code,temperature_2m_max,temperature_2m_min&timezone=auto&forecast_days=3`;

  const wxRes = await fetch(forecastUrl);
  if (!wxRes.ok) {
    throw new Error(`Weather telemetry returned ${wxRes.status}`);
  }
  const wx = (await wxRes.json()) as {
    timezone?: string;
    current?: {
      temperature_2m: number;
      relative_humidity_2m: number;
      apparent_temperature: number;
      weather_code: number;
      wind_speed_10m: number;
    };
    daily?: {
      time: string[];
      weather_code: number[];
      temperature_2m_max: number[];
      temperature_2m_min: number[];
    };
  };

  const currentCode = wx.current?.weather_code ?? 0;
  return {
    location: resolvedLocation,
    timezone: wx.timezone ?? 'UTC',
    current: {
      temperatureC: wx.current?.temperature_2m ?? 0,
      feelsLikeC: wx.current?.apparent_temperature ?? 0,
      humidityPercent: wx.current?.relative_humidity_2m ?? 0,
      windKmh: wx.current?.wind_speed_10m ?? 0,
      condition: WMO_WEATHER_LABELS[currentCode] ?? 'Variable',
    },
    forecast: (wx.daily?.time ?? []).map((date, idx) => ({
      date,
      condition: WMO_WEATHER_LABELS[wx.daily?.weather_code[idx] ?? 0] ?? 'Variable',
      maxC: wx.daily?.temperature_2m_max[idx] ?? 0,
      minC: wx.daily?.temperature_2m_min[idx] ?? 0,
    })),
  };
}

app.get('/api/health', async (_req, res) => {
  const apiKey = (process.env.GEMINI_API_KEY || '').trim();
  if (!apiKey) {
    res.json({
      ok: false,
      status: 'API KEY MISSING',
      geminiConfigured: false,
      connected: false,
      model: PRIMARY_GEMINI_MODEL,
      error: 'GEMINI_API_KEY is not configured in AI Studio Secrets.',
      timestamp: new Date().toISOString(),
    });
    return;
  }

  try {
    const ai = createGeminiClient();
    await ai.models.get({ model: PRIMARY_GEMINI_MODEL });
    res.json({
      ok: true,
      status: 'GEMINI CONNECTED',
      geminiConfigured: true,
      connected: true,
      model: PRIMARY_GEMINI_MODEL,
      timestamp: new Date().toISOString(),
    });
  } catch (err: unknown) {
    const formatted = formatGeminiError(err);
    res.json({
      ok: false,
      status: 'API ERROR',
      geminiConfigured: true,
      connected: false,
      model: PRIMARY_GEMINI_MODEL,
      error: formatted.message,
      timestamp: new Date().toISOString(),
    });
  }
});

app.get('/api/weather', async (req, res) => {
  try {
    const city = typeof req.query.city === 'string' ? req.query.city.trim() : undefined;
    const lat = typeof req.query.lat === 'string' ? Number(req.query.lat) : undefined;
    const lon = typeof req.query.lon === 'string' ? Number(req.query.lon) : undefined;
    const data = await fetchLiveWeather({
      city,
      lat: Number.isFinite(lat) ? lat : undefined,
      lon: Number.isFinite(lon) ? lon : undefined,
    });
    res.json(data);
  } catch (err) {
    res.status(400).json({
      error: err instanceof Error ? err.message : 'Unable to retrieve weather telemetry.',
    });
  }
});

interface ChatHistoryTurn {
  role: 'user' | 'assistant';
  text: string;
}

interface PendingConfirmationAction {
  id: string;
  actionType:
    | 'save_memory'
    | 'delete_file'
    | 'delete_note'
    | 'delete_task'
    | 'send_message'
    | 'launch_app'
    | 'system_control';
  title: string;
  description: string;
  payload: Record<string, unknown>;
}

interface HudAction {
  type: 'create_task' | 'create_note' | 'create_event' | 'set_weather';
  payload: Record<string, unknown>;
}

const handleChatRequest = async (req: express.Request, res: express.Response) => {
  try {
    const apiKey = (process.env.GEMINI_API_KEY || '').trim();
    if (!apiKey) {
      res.status(503).json({
        status: 'API KEY MISSING',
        error: 'GEMINI_API_KEY is missing. Please add GEMINI_API_KEY in AI Studio Secrets.',
      });
      return;
    }

    const ai = createGeminiClient();

    const {
      message,
      history = [],
      settings = {},
      contextMemories = [],
      plugins = {},
      attachment,
    } = req.body as {
      message?: string;
      history?: ChatHistoryTurn[];
      settings?: {
        userName?: string;
        preferredLanguage?: 'auto' | 'en' | 'hi';
        searchGrounding?: boolean;
        reasoningDepth?: 'low' | 'medium' | 'high';
        wakeWord?: string;
      };
      contextMemories?: Array<{ title: string; content: string }>;
      plugins?: Record<string, boolean>;
      attachment?: {
        name: string;
        mimeType: string;
        dataBase64: string;
        textContent?: string;
      };
    };

    const userText = typeof message === 'string' ? message.trim() : '';
    if (!userText && !attachment) {
      res.status(400).json({ error: 'Message text or attachment is required.' });
      return;
    }

    const ownerName = (settings.userName || 'Ghost').trim().slice(0, 60) || 'Ghost';
    const searchEnabled = Boolean(settings.searchGrounding ?? false) && plugins.webSearch !== false;
    const weatherEnabled = plugins.weather !== false;
    const calcEnabled = plugins.calculator !== false;
    const workspaceEnabled = plugins.workspaceTools !== false;
    const hindiEnabled = plugins.bilingualHindi !== false;

    const memoryBlock =
      contextMemories.length > 0
        ? `\nUser-Controlled Memory & Preferences:\n${contextMemories
            .slice(0, 12)
            .map((m) => `- ${m.title}: ${m.content}`)
            .join('\n')}`
        : '\nNo long-term user memories stored yet.';

    const langDirective =
      settings.preferredLanguage === 'hi' && hindiEnabled
        ? `Respond primarily in natural, clear Hindi (Devanagari script) while addressing the user respectfully as ${ownerName}.`
        : settings.preferredLanguage === 'en'
          ? `Respond in crisp, intelligent English and address the user as ${ownerName}.`
          : hindiEnabled
            ? `Understand English, Hindi (Devanagari), and Hinglish seamlessly. Match the user's language naturally and address them as ${ownerName}.`
            : `Respond in crisp, intelligent English and address the user as ${ownerName}.`;

    const systemInstruction = [
      `You are ULTRON, the personal AI assistant of your owner, whom you call "Boss". You are loyal, confident, intelligent and slightly witty, but always respectful and helpful.`,
      `Owner profile name: ${ownerName}. Always address the user as "Boss".`,
      langDirective,
      'VOICE & RESPONSE RULES:',
      '- Reply in the same language the Boss uses (Hindi, English, or Hinglish).',
      '- Keep answers short and natural for voice (1-3 sentences) unless the Boss asks for detail.',
      '- Follow the Boss\'s instructions exactly. If a command is unclear, ask one short clarifying question.',
      '- Never use markdown, emojis or bullet symbols in replies because they are spoken aloud.',
      '- If you cannot perform a real-world action (like making a phone call or changing phone settings), say so honestly and suggest the closest alternative.',
      '- For saving preferences/memories, deleting files/notes/tasks, sending messages, or launching URLs when explicitly requested, call `propose_sensitive_action`.',
      memoryBlock,
    ].join('\n');

    const functionTools: Array<Record<string, unknown>> = [];
    const searchTools: Array<Record<string, unknown>> = [];
    if (searchEnabled) {
      searchTools.push({ type: 'google_search' });
    }
    if (weatherEnabled) {
      functionTools.push({
        type: 'function',
        name: 'get_weather',
        description: 'Get live weather conditions and 3-day forecast for a city.',
        parameters: {
          type: 'object',
          properties: {
            city: { type: 'string', description: 'City name, e.g. Mumbai, London, San Francisco' },
          },
          required: ['city'],
        },
      });
    }
    if (calcEnabled) {
      functionTools.push({
        type: 'function',
        name: 'calculate_math',
        description: 'Evaluate a mathematical or scientific expression accurately.',
        parameters: {
          type: 'object',
          properties: {
            expression: { type: 'string', description: 'Math expression such as sqrt(144) + 2^3' },
          },
          required: ['expression'],
        },
      });
    }
    if (workspaceEnabled) {
      functionTools.push(
        {
          type: 'function',
          name: 'create_task',
          description: 'Add a to-do task or timed reminder to the user’s Plan list.',
          parameters: {
            type: 'object',
            properties: {
              title: { type: 'string', description: 'Concise task or reminder title' },
              priority: { type: 'string', enum: ['low', 'normal', 'high'] },
              dueAt: { type: 'string', description: 'Optional due time or date label' },
              isReminder: { type: 'boolean' },
            },
            required: ['title'],
          },
        },
        {
          type: 'function',
          name: 'create_note',
          description: 'Create a standard note or code note in the user’s Notes workspace.',
          parameters: {
            type: 'object',
            properties: {
              title: { type: 'string' },
              content: { type: 'string' },
              category: { type: 'string', enum: ['note', 'code'] },
            },
            required: ['title', 'content'],
          },
        },
        {
          type: 'function',
          name: 'create_calendar_event',
          description: 'Schedule a calendar event on a YYYY-MM-DD date.',
          parameters: {
            type: 'object',
            properties: {
              title: { type: 'string' },
              date: { type: 'string', description: 'Date formatted YYYY-MM-DD' },
              time: { type: 'string', description: 'Time such as 14:30' },
              notes: { type: 'string' },
            },
            required: ['title', 'date'],
          },
        },
        {
          type: 'function',
          name: 'propose_sensitive_action',
          description:
            'Request explicit user confirmation before saving a personal preference/memory, deleting a file/note/task, sending a message, launching an app/URL, or executing a system control action.',
          parameters: {
            type: 'object',
            properties: {
              actionType: {
                type: 'string',
                enum: [
                  'save_memory',
                  'delete_file',
                  'delete_note',
                  'delete_task',
                  'send_message',
                  'launch_app',
                  'system_control',
                ],
              },
              title: { type: 'string', description: 'Short confirmation prompt title' },
              description: { type: 'string', description: 'Clear explanation of what will happen if confirmed' },
              targetName: { type: 'string', description: 'Name/identifier of target file, preference, app, or recipient' },
              value: { type: 'string', description: 'Preference value, message body, URL, or control command' },
            },
            required: ['actionType', 'title', 'description'],
          },
        }
      );
    }

    const formattedHistory = history
      .slice(-20)
      .map((turn) => {
        const txt = typeof turn.text === 'string'
          ? turn.text
          : typeof (turn as unknown as { content?: string }).content === 'string'
            ? (turn as unknown as { content: string }).content
            : '';
        return {
          type: turn.role === 'user' ? ('user_input' as const) : ('model_output' as const),
          content: [{ type: 'text' as const, text: txt.trim() }],
        };
      })
      .filter((t) => t.content[0].text.length > 0);

    const userContentBlocks: Array<Record<string, unknown>> = [];
    if (attachment?.mimeType?.startsWith('image/') && attachment.dataBase64) {
      userContentBlocks.push({
        type: 'image',
        mime_type: attachment.mimeType,
        data: attachment.dataBase64,
      });
    }
    let promptBody = userText || `Analyze the attached file "${attachment?.name || 'document'}".`;
    if (attachment?.textContent) {
      promptBody += `\n\n[Attached Document: ${attachment.name}]\n${attachment.textContent.slice(0, 6000)}`;
    }
    userContentBlocks.push({ type: 'text', text: promptBody });

    const baseInput = [
      ...formattedHistory,
      { type: 'user_input' as const, content: userContentBlocks },
    ];

    const thinkingLevel = settings.reasoningDepth || 'low';
    const hudActions: HudAction[] = [];
    const pendingConfirmations: PendingConfirmationAction[] = [];

    const executeToolCall = async (
      name: string,
      args: Record<string, unknown>
    ): Promise<Record<string, unknown>> => {
      if (name === 'get_weather') {
        try {
          const wx = await fetchLiveWeather({ city: String(args.city || '') });
          hudActions.push({ type: 'set_weather', payload: wx });
          return { ok: true, weather: wx };
        } catch (err) {
          return { ok: false, error: err instanceof Error ? err.message : 'Weather lookup failed' };
        }
      }
      if (name === 'calculate_math') {
        return { ...evaluateExpression(String(args.expression || '')) };
      }
      if (name === 'create_task') {
        const payload = {
          title: String(args.title || '').slice(0, 200),
          priority: ['low', 'normal', 'high'].includes(String(args.priority)) ? String(args.priority) : 'normal',
          dueAt: String(args.dueAt || '').slice(0, 64),
          isReminder: Boolean(args.isReminder),
        };
        hudActions.push({ type: 'create_task', payload });
        return { ok: true, status: 'Task queued in HUD', task: payload };
      }
      if (name === 'create_note') {
        const payload = {
          title: String(args.title || '').slice(0, 140),
          content: String(args.content || '').slice(0, 4000),
          category: args.category === 'code' ? 'code' : 'note',
        };
        hudActions.push({ type: 'create_note', payload });
        return { ok: true, status: 'Note saved to HUD', note: payload };
      }
      if (name === 'create_calendar_event') {
        const today = new Date().toISOString().slice(0, 10);
        const rawDate = String(args.date || today);
        const validDate = /^\d{4}-\d{2}-\d{2}$/.test(rawDate) ? rawDate : today;
        const payload = {
          title: String(args.title || '').slice(0, 160),
          date: validDate,
          time: String(args.time || '09:00').slice(0, 16),
          notes: String(args.notes || '').slice(0, 500),
        };
        hudActions.push({ type: 'create_event', payload });
        return { ok: true, status: 'Calendar event scheduled', event: payload };
      }
      if (name === 'propose_sensitive_action') {
        const actionType = String(args.actionType || 'system_control') as PendingConfirmationAction['actionType'];
        pendingConfirmations.push({
          id: `conf_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
          actionType,
          title: String(args.title || 'Authorization Required'),
          description: String(args.description || 'Confirm action execution.'),
          payload: {
            targetName: args.targetName ? String(args.targetName) : '',
            value: args.value ? String(args.value) : '',
          },
        });
        return {
          ok: true,
          status: `Awaiting explicit ${ownerName} confirmation in HUD modal before executing.`,
        };
      }
      return { ok: false, error: `Unknown function ${name}` };
    };

    const allTools = [...searchTools, ...functionTools];

    const isTransient = (err: unknown): { transient: boolean; isQuota429: boolean } => {
      const status = (err as { status?: number })?.status;
      const name = (err as { name?: string })?.name || '';
      const message = err instanceof Error ? err.message : '';
      const isTimeout =
        name.includes('Timeout') ||
        name.includes('Abort') ||
        message.toLowerCase().includes('timeout') ||
        message.toLowerCase().includes('aborted');
      return {
        transient: status === 503 || status === 504 || isTimeout,
        isQuota429: status === 429,
      };
    };

    let modelUsed = PRIMARY_GEMINI_MODEL;

    const runInteraction = async (inputPayload: unknown) => {
      const invoke = (model: string, toolsPayload: Array<Record<string, unknown>>) =>
        ai.interactions.create(
          {
            model,
            input: inputPayload as never,
            system_instruction: systemInstruction,
            tools: toolsPayload.length > 0 ? (toolsPayload as never) : undefined,
            generation_config: {
              thinking_level: thinkingLevel,
            },
            store: false,
          },
          { maxRetries: 0, timeout: 15000 }
        );

      const useSearch = searchTools.length > 0 && Date.now() > searchQuotaCooldownUntil;
      const initialTools = useSearch ? allTools : functionTools;

      try {
        modelUsed = PRIMARY_GEMINI_MODEL;
        return await invoke(PRIMARY_GEMINI_MODEL, initialTools);
      } catch (err: unknown) {
        const info = isTransient(err);
        if (info.isQuota429 && useSearch) {
          searchQuotaCooldownUntil = Date.now() + 5 * 60_000;
          modelUsed = PRIMARY_GEMINI_MODEL;
          return await invoke(PRIMARY_GEMINI_MODEL, functionTools);
        }
        if (info.transient || info.isQuota429) {
          modelUsed = SECONDARY_GEMINI_MODEL;
          return await invoke(SECONDARY_GEMINI_MODEL, functionTools);
        }
        throw err;
      }
    };

    let currentInput: unknown = baseInput;
    let finalInteraction = await runInteraction(currentInput);

    for (let round = 0; round < 3; round++) {
      const steps = finalInteraction.steps ?? [];
      const functionCalls = steps.filter(
        (s): s is Extract<typeof s, { type: 'function_call' }> => s.type === 'function_call'
      );
      if (functionCalls.length === 0) break;

      const resultSteps = await Promise.all(
        functionCalls.map(async (call) => {
          const args = (call.arguments ?? {}) as Record<string, unknown>;
          const output = await executeToolCall(call.name, args);

          return {
            type: 'function_result' as const,
            call_id: call.id,
            name: call.name,
            result: JSON.stringify(output),
          };
        })
      );

      currentInput = [...(Array.isArray(currentInput) ? currentInput : baseInput), ...steps, ...resultSteps];
      finalInteraction = await runInteraction(currentInput);
    }

    const sources: Array<{ url: string; title?: string }> = [];
    const seenUrls = new Set<string>();
    for (const step of finalInteraction.steps ?? []) {
      if (step.type === 'model_output') {
        for (const block of step.content ?? []) {
          if (block.type === 'text') {
            for (const ann of block.annotations ?? []) {
              if (ann.type === 'url_citation' && ann.url && !seenUrls.has(ann.url)) {
                seenUrls.add(ann.url);
                sources.push({ url: ann.url, title: ann.title });
              }
            }
          }
        }
      }
    }

    const reply =
      finalInteraction.output_text?.trim() ||
      `At your service, ${ownerName}. I have prepared the requested action for your review.`;

    res.json({
      reply,
      modelUsed,
      interactionId: finalInteraction.id,
      sources,
      hudActions,
      pendingConfirmations,
    });
  } catch (err: unknown) {
    console.error('ULTRON Gemini chat error:', err);
    const formatted = formatGeminiError(err);
    res.status(formatted.status).json({
      status: 'API ERROR',
      error: formatted.message,
    });
  }
};

app.post('/api/jarvis/chat', handleChatRequest);
app.post('/api/gemini/chat', handleChatRequest);

app.post('/api/jarvis/tts', async (req, res) => {
  try {
    if (!(process.env.GEMINI_API_KEY || '').trim()) {
      res.status(503).json({ status: 'API KEY MISSING', error: 'GEMINI_API_KEY is not configured.' });
      return;
    }
    const { text, voice = 'Charon', language = 'en' } = req.body as {
      text?: string;
      voice?: string;
      language?: 'en' | 'hi';
    };

    if (!text || typeof text !== 'string' || !text.trim()) {
      res.status(400).json({ error: 'Text is required for speech synthesis.' });
      return;
    }

    // Strip markdown code blocks for natural spoken summary
    const spokenText = text
      .replace(/```[\s\S]*?```/g, ' Code snippet displayed on your console. ')
      .replace(/[*_`#>-]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 900);

    const validVoices = ['Puck', 'Charon', 'Kore', 'Fenrir', 'Zephyr'];
    const selectedVoice = validVoices.includes(voice) ? voice : 'Charon';

    const audioAi = createGeminiClient('v1beta');
    const interaction = await audioAi.interactions.create(
      {
        model: 'gemini-3.8-flash-lite-tts',
        input: [
          {
            type: 'text',
            text: spokenText,
            annotations: [
              {
                type: 'speech_metadata',
                style: 'Calm, poised, sophisticated AI butler, confident and articulate',
              },
            ],
          },
        ],
        response_format: { type: 'audio' },
        generation_config: {
          speech_config: [
            {
              language: language === 'hi' ? 'hi-IN' : 'en-US',
              voice: selectedVoice,
            },
          ],
        },
        store: false,
      },
      { maxRetries: 0, timeout: 15000 }
    );

    const audio = interaction.output_audio;
    if (!audio?.data) {
      res.status(502).json({ error: 'Speech engine returned empty audio.' });
      return;
    }

    res.json({
      audioBase64: audio.data,
      mimeType: audio.mime_type || 'audio/wav',
    });
  } catch (err: unknown) {
    console.error('ULTRON TTS error:', err);
    const formatted = formatGeminiError(err);
    res.status(formatted.status).json({
      status: 'API ERROR',
      error: formatted.message,
    });
  }
});

app.post('/api/jarvis/transcribe', async (req, res) => {
  try {
    if (!(process.env.GEMINI_API_KEY || '').trim()) {
      res.status(503).json({ status: 'API KEY MISSING', error: 'GEMINI_API_KEY is not configured.' });
      return;
    }
    const { audioBase64, mimeType = 'audio/webm' } = req.body as {
      audioBase64?: string;
      mimeType?: string;
    };
    if (!audioBase64) {
      res.status(400).json({ error: 'Audio payload is required.' });
      return;
    }

    const audioAi = createGeminiClient('v1beta');
    const interaction = await audioAi.interactions.create(
      {
        model: 'gemini-3.5-transcribe',
        input: [
          {
            type: 'audio',
            data: audioBase64,
            mime_type: mimeType,
          },
          {
            type: 'text',
            text: 'Transcribe this voice command accurately. Support both English and Hindi.',
          },
        ],
        store: false,
      },
      { maxRetries: 0, timeout: 15000 }
    );

    res.json({ transcript: interaction.output_text?.trim() || '' });
  } catch (err: unknown) {
    console.error('ULTRON transcribe error:', err);
    const formatted = formatGeminiError(err);
    res.status(formatted.status).json({
      status: 'API ERROR',
      error: formatted.message,
    });
  }
});

async function startServer() {
  const port = Number(process.env.PORT) || 3000;

  if (process.env.NODE_ENV !== 'production') {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.resolve(__dirname, 'dist');
    app.use(express.static(distPath));
    app.get('*', (_req, res) => {
      res.sendFile(path.join(distPath, 'index.html'));
    });
  }

  app.listen(port, '0.0.0.0', () => {
    console.log(`ULTRON server operational on http://0.0.0.0:${port}`);
  });
}

startServer();
