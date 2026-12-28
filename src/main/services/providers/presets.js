'use strict';
// Built-in online providers. Everything except Anthropic speaks the
// OpenAI-compatible chat completions API, so one adapter covers them all.
// Model lists are fetched live from each provider ("Refresh models").

const PRESETS = [
  {
    id: 'anthropic',
    type: 'anthropic',
    name: 'Anthropic (Claude)',
    baseUrl: '',
    keyUrl: 'https://platform.claude.com/',
    needsKey: true,
    models: ['claude-opus-5-6', 'claude-sonnet-5-6', 'claude-haiku-5-5', 'claude-fable-5-2'],
    note: 'Claude models. Leave the key empty to use ANTHROPIC_API_KEY or an "ant auth login" sign-in.',
  },
  { id: 'openai', type: 'openai', name: 'OpenAI', baseUrl: 'https://api.openai.com/v1', keyUrl: 'https://platform.openai.com/api-keys', needsKey: true, models: [] },
  { id: 'gemini', type: 'openai', name: 'Google Gemini', baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai', keyUrl: 'https://aistudio.google.com/apikey', needsKey: true, models: [] },
  { id: 'openrouter', type: 'openai', name: 'OpenRouter', baseUrl: 'https://openrouter.ai/api/v1', keyUrl: 'https://openrouter.ai/keys', needsKey: true, models: [], note: 'One key for hundreds of models, including free ones.' },
  { id: 'groq', type: 'openai', name: 'Groq', baseUrl: 'https://api.groq.com/openai/v1', keyUrl: 'https://console.groq.com/keys', needsKey: true, models: [] },
  { id: 'deepseek', type: 'openai', name: 'DeepSeek', baseUrl: 'https://api.deepseek.com/v1', keyUrl: 'https://platform.deepseek.com/api_keys', needsKey: true, models: [] },
  { id: 'mistral', type: 'openai', name: 'Mistral', baseUrl: 'https://api.mistral.ai/v1', keyUrl: 'https://console.mistral.ai/api-keys', needsKey: true, models: [] },
  { id: 'xai', type: 'openai', name: 'xAI', baseUrl: 'https://api.x.ai/v1', keyUrl: 'https://console.x.ai', needsKey: true, models: [] },
  { id: 'together', type: 'openai', name: 'Together AI', baseUrl: 'https://api.together.xyz/v1', keyUrl: 'https://api.together.ai/settings/api-keys', needsKey: true, models: [] },
  { id: 'ollama', type: 'openai', name: 'Ollama (on this PC)', baseUrl: 'http://localhost:11434/v1', keyUrl: 'https://ollama.com/download', needsKey: false, models: [], note: 'Uses models you already pulled with Ollama. No key needed.' },
  { id: 'lmstudio', type: 'openai', name: 'LM Studio (on this PC)', baseUrl: 'http://localhost:1234/v1', keyUrl: 'https://lmstudio.ai', needsKey: false, models: [], note: 'Start the LM Studio local server first. No key needed.' },
];

module.exports = { PRESETS };
