'use strict';
// Curated models that run on ordinary PCs (CPU only, 4-16 GB RAM). These are
// the same model families Ollama offers, as direct GGUF downloads from Hugging
// Face that the built-in engine runs without any other software.
// `npm run verify-catalog` checks every link and prints its real size.
//
//   use      what the model is for; drives the "What do you need?" filter
//   purpose  one plain sentence shown on the card
//   ramGB    total system RAM the model is comfortable with (model + context
//            + Windows itself), not the size of the file
//   ollama   the name of the same model in the Ollama library

const USES = {
  coding: { label: 'Coding', hint: 'Write, explain and edit code in your project' },
  chat: { label: 'Chat & writing', hint: 'Questions, explanations, emails, summaries' },
  reasoning: { label: 'Reasoning', hint: 'Thinks step by step before it answers' },
  tiny: { label: 'Fastest', hint: 'Very small models for old or busy PCs' },
};

function model(id, name, maker, params, sizeGB, ramGB, use, purpose, repo, file, ollama, extra = {}) {
  return {
    id, name, maker, params, quant: 'Q4_K_M', sizeGB, ramGB, use, purpose, ollama,
    repo, file,
    url: `https://huggingface.co/${repo}/resolve/main/${file}`,
    page: `https://huggingface.co/${repo}`,
    recommended: false,
    ...extra,
  };
}

const CATALOG = [
  // ---- coding ----------------------------------------------------------------
  model('qwen2.5-coder-3b', 'Qwen2.5 Coder 3B', 'Alibaba', '3B', 2.0, 8, ['coding'],
    'Best coding model for an 8 GB PC. Reads your files and makes edits reliably.',
    'Qwen/Qwen2.5-Coder-3B-Instruct-GGUF', 'qwen2.5-coder-3b-instruct-q4_k_m.gguf', 'qwen2.5-coder:3b', { recommended: true }),
  model('qwen2.5-coder-1.5b', 'Qwen2.5 Coder 1.5B', 'Alibaba', '1.5B', 1.0, 4, ['coding', 'tiny'],
    'Quick coding help on low-end PCs: small edits, snippets and explanations.',
    'Qwen/Qwen2.5-Coder-1.5B-Instruct-GGUF', 'qwen2.5-coder-1.5b-instruct-q4_k_m.gguf', 'qwen2.5-coder:1.5b'),
  model('qwen2.5-coder-0.5b', 'Qwen2.5 Coder 0.5B', 'Alibaba', '0.5B', 0.5, 4, ['coding', 'tiny'],
    'Smallest coder. Good for testing your setup or autocomplete-style answers.',
    'Qwen/Qwen2.5-Coder-0.5B-Instruct-GGUF', 'qwen2.5-coder-0.5b-instruct-q4_k_m.gguf', 'qwen2.5-coder:0.5b'),
  model('qwen2.5-coder-7b', 'Qwen2.5 Coder 7B', 'Alibaba', '7B', 4.4, 12, ['coding'],
    'Much stronger coder for bigger tasks. Needs 12 GB+; slow but usable on 8 GB.',
    'bartowski/Qwen2.5-Coder-7B-Instruct-GGUF', 'Qwen2.5-Coder-7B-Instruct-Q4_K_M.gguf', 'qwen2.5-coder:7b'),
  model('qwen2.5-coder-14b', 'Qwen2.5 Coder 14B', 'Alibaba', '14B', 8.4, 16, ['coding'],
    'Near cloud-quality code edits for PCs with 16 GB+ RAM.',
    'bartowski/Qwen2.5-Coder-14B-Instruct-GGUF', 'Qwen2.5-Coder-14B-Instruct-Q4_K_M.gguf', 'qwen2.5-coder:14b'),
  model('deepseek-coder-1.3b', 'DeepSeek Coder 1.3B', 'DeepSeek', '1.3B', 0.8, 4, ['coding', 'tiny'],
    'Tiny code writer for short functions and quick fixes.',
    'TheBloke/deepseek-coder-1.3b-instruct-GGUF', 'deepseek-coder-1.3b-instruct.Q4_K_M.gguf', 'deepseek-coder:1.3b'),
  model('deepseek-coder-6.7b', 'DeepSeek Coder 6.7B', 'DeepSeek', '6.7B', 3.8, 12, ['coding'],
    'Solid all-round programmer across many languages. Best with 12 GB+.',
    'TheBloke/deepseek-coder-6.7B-instruct-GGUF', 'deepseek-coder-6.7b-instruct.Q4_K_M.gguf', 'deepseek-coder:6.7b'),
  model('codellama-7b', 'Code Llama 7B', 'Meta', '7B', 3.8, 12, ['coding'],
    'Meta\'s classic code model. Good at completing and explaining code.',
    'TheBloke/CodeLlama-7B-Instruct-GGUF', 'codellama-7b-instruct.Q4_K_M.gguf', 'codellama:7b'),
  model('codegemma-7b', 'CodeGemma 7B', 'Google', '7B', 5.0, 12, ['coding'],
    'Google\'s code assistant: generation, review and questions about code.',
    'bartowski/codegemma-1.1-7b-it-GGUF', 'codegemma-1.1-7b-it-Q4_K_M.gguf', 'codegemma:7b'),
  model('yi-coder-1.5b', 'Yi Coder 1.5B', '01.AI', '1.5B', 0.9, 4, ['coding', 'tiny'],
    'Small coder with a long memory for its size. Good for web projects.',
    'bartowski/Yi-Coder-1.5B-Chat-GGUF', 'Yi-Coder-1.5B-Chat-Q4_K_M.gguf', 'yi-coder:1.5b'),

  // ---- chat & writing --------------------------------------------------------
  model('llama-3.2-3b', 'Llama 3.2 3B', 'Meta', '3B', 1.9, 8, ['chat'],
    'Best everyday assistant for an 8 GB PC: questions, writing, summaries.',
    'bartowski/Llama-3.2-3B-Instruct-GGUF', 'Llama-3.2-3B-Instruct-Q4_K_M.gguf', 'llama3.2:3b', { recommended: true }),
  model('llama-3.2-1b', 'Llama 3.2 1B', 'Meta', '1B', 0.8, 4, ['chat', 'tiny'],
    'Instant answers on almost any PC. Simple questions and short text.',
    'bartowski/Llama-3.2-1B-Instruct-GGUF', 'Llama-3.2-1B-Instruct-Q4_K_M.gguf', 'llama3.2:1b'),
  model('llama-3.1-8b', 'Llama 3.1 8B', 'Meta', '8B', 4.6, 12, ['chat'],
    'Stronger general assistant with better knowledge. Best with 12 GB+.',
    'bartowski/Meta-Llama-3.1-8B-Instruct-GGUF', 'Meta-Llama-3.1-8B-Instruct-Q4_K_M.gguf', 'llama3.1:8b'),
  model('gemma-3-4b', 'Gemma 3 4B', 'Google', '4B', 2.3, 8, ['chat'],
    'Clear, natural writing and good general knowledge in many languages.',
    'bartowski/google_gemma-3-4b-it-GGUF', 'google_gemma-3-4b-it-Q4_K_M.gguf', 'gemma3:4b'),
  model('gemma-3-1b', 'Gemma 3 1B', 'Google', '1B', 0.8, 4, ['chat', 'tiny'],
    'Tiny Gemma for quick chat on low-memory PCs.',
    'bartowski/google_gemma-3-1b-it-GGUF', 'google_gemma-3-1b-it-Q4_K_M.gguf', 'gemma3:1b'),
  model('gemma-3-12b', 'Gemma 3 12B', 'Google', '12B', 6.8, 16, ['chat'],
    'High-quality writing and analysis for PCs with 16 GB+ RAM.',
    'bartowski/google_gemma-3-12b-it-GGUF', 'google_gemma-3-12b-it-Q4_K_M.gguf', 'gemma3:12b'),
  model('gemma-2-2b', 'Gemma 2 2B', 'Google', '2B', 1.6, 6, ['chat'],
    'Small, friendly assistant for everyday questions.',
    'bartowski/gemma-2-2b-it-GGUF', 'gemma-2-2b-it-Q4_K_M.gguf', 'gemma2:2b'),
  model('phi-4-mini', 'Phi-4 Mini', 'Microsoft', '3.8B', 2.3, 8, ['chat', 'coding'],
    'Follows instructions closely. Good for both explanations and code.',
    'bartowski/microsoft_Phi-4-mini-instruct-GGUF', 'microsoft_Phi-4-mini-instruct-Q4_K_M.gguf', 'phi4-mini'),
  model('phi-3.5-mini', 'Phi-3.5 Mini', 'Microsoft', '3.8B', 2.2, 8, ['chat', 'coding'],
    'Strong logic for its size. Good at explaining how code works.',
    'bartowski/Phi-3.5-mini-instruct-GGUF', 'Phi-3.5-mini-instruct-Q4_K_M.gguf', 'phi3.5'),
  model('phi-4', 'Phi-4 14B', 'Microsoft', '14B', 8.4, 16, ['chat', 'reasoning'],
    'Microsoft\'s flagship small model: careful analysis and maths. 16 GB+.',
    'bartowski/phi-4-GGUF', 'phi-4-Q4_K_M.gguf', 'phi4'),
  model('qwen2.5-3b', 'Qwen2.5 3B', 'Alibaba', '3B', 1.9, 8, ['chat'],
    'General assistant that is good at structured answers and many languages.',
    'Qwen/Qwen2.5-3B-Instruct-GGUF', 'qwen2.5-3b-instruct-q4_k_m.gguf', 'qwen2.5:3b'),
  model('qwen2.5-1.5b', 'Qwen2.5 1.5B', 'Alibaba', '1.5B', 1.0, 4, ['chat', 'tiny'],
    'Fast multilingual chat for 4 GB PCs.',
    'Qwen/Qwen2.5-1.5B-Instruct-GGUF', 'qwen2.5-1.5b-instruct-q4_k_m.gguf', 'qwen2.5:1.5b'),
  model('qwen2.5-7b', 'Qwen2.5 7B', 'Alibaba', '7B', 4.4, 12, ['chat'],
    'Capable all-rounder with strong tool-use skills. Best with 12 GB+.',
    'bartowski/Qwen2.5-7B-Instruct-GGUF', 'Qwen2.5-7B-Instruct-Q4_K_M.gguf', 'qwen2.5:7b'),
  model('mistral-7b-v0.3', 'Mistral 7B v0.3', 'Mistral', '7B', 4.1, 12, ['chat'],
    'Reliable classic for writing and general questions. Best with 12 GB+.',
    'bartowski/Mistral-7B-Instruct-v0.3-GGUF', 'Mistral-7B-Instruct-v0.3-Q4_K_M.gguf', 'mistral:7b'),
  model('mistral-nemo-12b', 'Mistral Nemo 12B', 'Mistral', '12B', 7.0, 16, ['chat'],
    'Long documents and detailed writing. For PCs with 16 GB+ RAM.',
    'bartowski/Mistral-Nemo-Instruct-2407-GGUF', 'Mistral-Nemo-Instruct-2407-Q4_K_M.gguf', 'mistral-nemo'),
  model('hermes-3-3b', 'Hermes 3 (Llama 3.2 3B)', 'Nous Research', '3B', 1.9, 8, ['chat', 'coding'],
    'Tuned for following instructions and using tools. Good agent on 8 GB.',
    'NousResearch/Hermes-3-Llama-3.2-3B-GGUF', 'Hermes-3-Llama-3.2-3B.Q4_K_M.gguf', 'hermes3:3b'),
  model('granite-3.1-2b', 'Granite 3.1 2B', 'IBM', '2B', 1.5, 6, ['chat', 'coding'],
    'Business-style assistant: summaries, extraction and simple coding.',
    'bartowski/granite-3.1-2b-instruct-GGUF', 'granite-3.1-2b-instruct-Q4_K_M.gguf', 'granite3.1-dense:2b'),
  model('smollm2-1.7b', 'SmolLM2 1.7B', 'Hugging Face', '1.7B', 1.0, 4, ['chat', 'tiny'],
    'Efficient small model built for laptops.',
    'bartowski/SmolLM2-1.7B-Instruct-GGUF', 'SmolLM2-1.7B-Instruct-Q4_K_M.gguf', 'smollm2:1.7b'),

  // ---- reasoning -------------------------------------------------------------
  model('deepseek-r1-1.5b', 'DeepSeek R1 1.5B', 'DeepSeek', '1.5B', 1.0, 4, ['reasoning', 'tiny'],
    'Shows its thinking before answering. Light enough for 4 GB PCs.',
    'bartowski/DeepSeek-R1-Distill-Qwen-1.5B-GGUF', 'DeepSeek-R1-Distill-Qwen-1.5B-Q4_K_M.gguf', 'deepseek-r1:1.5b'),
  model('deepseek-r1-7b', 'DeepSeek R1 7B', 'DeepSeek', '7B', 4.4, 12, ['reasoning'],
    'Works through hard problems step by step: logic, maths, debugging.',
    'bartowski/DeepSeek-R1-Distill-Qwen-7B-GGUF', 'DeepSeek-R1-Distill-Qwen-7B-Q4_K_M.gguf', 'deepseek-r1:7b'),
  model('deepseek-r1-8b', 'DeepSeek R1 8B (Llama)', 'DeepSeek', '8B', 4.6, 12, ['reasoning'],
    'Reasoning model with a more natural writing style. Best with 12 GB+.',
    'bartowski/DeepSeek-R1-Distill-Llama-8B-GGUF', 'DeepSeek-R1-Distill-Llama-8B-Q4_K_M.gguf', 'deepseek-r1:8b'),
  model('qwen3-4b', 'Qwen3 4B', 'Alibaba', '4B', 2.3, 8, ['reasoning', 'chat'],
    'Newer Qwen that can think before answering. Strong for its size on 8 GB.',
    'unsloth/Qwen3-4B-GGUF', 'Qwen3-4B-Q4_K_M.gguf', 'qwen3:4b', { recommended: true }),
  model('qwen3-1.7b', 'Qwen3 1.7B', 'Alibaba', '1.7B', 1.0, 4, ['reasoning', 'tiny'],
    'Small thinking model for 4 GB PCs.',
    'unsloth/Qwen3-1.7B-GGUF', 'Qwen3-1.7B-Q4_K_M.gguf', 'qwen3:1.7b'),
  model('qwen3-8b', 'Qwen3 8B', 'Alibaba', '8B', 4.7, 12, ['reasoning', 'chat'],
    'Careful reasoning and tool use. Best with 12 GB+.',
    'unsloth/Qwen3-8B-GGUF', 'Qwen3-8B-Q4_K_M.gguf', 'qwen3:8b'),

  // ---- fastest ---------------------------------------------------------------
  model('tinyllama-1.1b', 'TinyLlama 1.1B', 'TinyLlama', '1.1B', 0.6, 4, ['tiny', 'chat'],
    'Runs on nearly anything. Simple chat only.',
    'TheBloke/TinyLlama-1.1B-Chat-v1.0-GGUF', 'tinyllama-1.1b-chat-v1.0.Q4_K_M.gguf', 'tinyllama'),
  model('smollm2-360m', 'SmolLM2 360M', 'Hugging Face', '360M', 0.3, 4, ['tiny'],
    'Smallest useful model: instant replies, very basic answers.',
    'bartowski/SmolLM2-360M-Instruct-GGUF', 'SmolLM2-360M-Instruct-Q4_K_M.gguf', 'smollm2:360m'),
  model('qwen3-0.6b', 'Qwen3 0.6B', 'Alibaba', '0.6B', 0.4, 4, ['tiny', 'reasoning'],
    'Tiny model that still reasons a little. Good for very old PCs.',
    'unsloth/Qwen3-0.6B-GGUF', 'Qwen3-0.6B-Q4_K_M.gguf', 'qwen3:0.6b'),
  model('gemma-3-270m', 'Gemma 3 270M', 'Google', '270M', 0.25, 4, ['tiny'],
    'Feather-weight model for simple, short tasks.',
    'unsloth/gemma-3-270m-it-GGUF', 'gemma-3-270m-it-Q4_K_M.gguf', 'gemma3:270m'),
];

module.exports = { CATALOG, USES };
