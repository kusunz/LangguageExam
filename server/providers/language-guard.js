/**
 * Language Guard Pipeline for JapanesePractice exam generation
 * Pipeline: Generator -> Language Guard Verify -> Targeted Patch
 * Max 3 verify->patch loops. Only failing fields are re-sent to patcher.
 */

const { callLLMWithFallback } = require('./fallback-chain');
const { GENERATE_SYSTEM } = require('./prompt-roles');

function envModel(name) {
  const value = String(process.env[name] || '').trim();
  return value || null;
}

function getGuardProviderStages(preferredNineRouterModel) {
  const geminiApiKey = process.env.GEMINI_API_KEY_A || process.env.GEMINI_API_KEY || null;
  const stages = [
    {
      name: '9router',
      model: preferredNineRouterModel || envModel('NINEROUTER_MODEL_REPAIR_PRIMARY') || envModel('NINEROUTER_MODEL_GENERATE_PRIMARY'),
      configured: Boolean(process.env.NINEROUTER_API_KEY_1 || process.env.NINEROUTER_API_KEY)
    },
    {
      name: 'openrouter',
      model: envModel('OPENROUTER_MODEL_REPAIR_PRIMARY') || envModel('OPENROUTER_MODEL_GENERATE_PRIMARY'),
      configured: Boolean(process.env.OPENROUTER_API_KEY)
    },
    {
      name: 'nim',
      model: envModel('NIM_MODEL_REPAIR_PRIMARY') || envModel('NIM_MODEL_REPAIR_SECONDARY') || envModel('NIM_MODEL_GENERATE_PRIMARY') || envModel('NIM_MODEL_PRIMARY'),
      configured: Boolean(process.env.NIM_API_KEY || process.env.NVIDIA_API_KEY)
    },
    {
      name: 'gemini',
      model: envModel('GEMINI_MODEL_REPAIR_FALLBACK') || envModel('GEMINI_MODEL_FALLBACK'),
      apiKey: geminiApiKey,
      configured: Boolean(geminiApiKey)
    }
  ];

  return stages.filter((stage) => stage.configured && stage.model);
}

const LANGUAGE_GUARD_SYSTEM = `You are a strict language guard for JLPT/HSK exam generation. Output ONLY valid JSON.

INPUT: A generated exam object (JSON) plus the expected schema and target language (JA / ZH / VI).

RULES:
1. Output ONLY JSON - no markdown, no explanation, no commentary.
2. Response schema: { "pass": boolean, "issues": [ { "field": string, "message": string, "severity": "error"|"warning" } ], "summary": string }
3. Check target language: all visible text (questions, options, explanations) must be in the declared target language. Mixed languages = error.
4. Check JSON schema: all required fields present, correct types, no extra unknown fields.
5. Check mondai format: each mondai must have mondai_id, title_vi, instructions_vi and items; each item must have type, prompt, choices (array of 4), answer_index (0-3), explain_brief (Vietnamese), tags.
6. Check for hallucination: no invented kanji/hanzi/vi words not in the level scope.
7. severity "error" means the field must be fixed before use. "warning" means minor issue.
8. If pass is true, issues must be empty.

Example output:
{ "pass": true, "issues": [], "summary": "All checks passed" }
{ "pass": false, "issues": [ { "field": "questions[2].question", "message": "Contains Chinese text instead of Vietnamese", "severity": "error" } ], "summary": "2 errors found"}`;

const PATCH_SYSTEM = `You are a targeted JSON patch specialist for JLPT/HSK exam output. Output ONLY valid JSON.

INPUT: The original generated exam object (JSON) plus a list of issues from the language guard (field, message, severity).

RULES:
1. Output ONLY the FULL corrected exam object as valid JSON - no markdown, no explanation.
2. ONLY modify the fields listed in the issues. Preserve all other fields exactly as-is.
3. Do NOT regenerate questions that passed verification.
4. Fix language: rewrite flagged text into the target language (JA / ZH / VI) without changing meaning or difficulty.
5. Fix schema: add missing required fields, correct types, remove unknown fields.
6. Fix mondai format: ensure mondai_id, title_vi, instructions_vi and items exist; each item needs type, prompt, choices[4], answer_index(0-3), explain_brief (Vietnamese), tags.
7. Maintain the same structure and array length as the original output.
8. Output must be complete, valid JSON matching the original schema.`;

function extractJsonLoose(text) {
  const cleaned = String(text || "")
    .replace(/```json/gi, "")
    .replace(/```/g, "")
    .trim();
  const start = cleaned.search(/[\[{]/);
  if (start === -1) return cleaned;
  let depth = 0;
  let inString = false;
  let escape = false;
  for (let index = start; index < cleaned.length; index++) {
    const char = cleaned[index];
    if (escape) { escape = false; continue; }
    if (char === "\\") { escape = true; continue; }
    if (char === '"') { inString = !inString; continue; }
    if (inString) continue;
    if (char === "{" || char === "[") depth += 1;
    if (char === "}" || char === "]") depth -= 1;
    if (depth === 0) return cleaned.slice(start, index + 1);
  }
  return cleaned.slice(start);
}

async function callLanguageGuardWithFallback(options) {
  return callLLMWithFallback({
    ...options,
    stages: getGuardProviderStages(options.model),
    combineSystemPromptForGemini: true,
    noProvidersMessage: 'No configured provider and model for language guard',
    onProviderError: (error, providerStage) => {
      console.warn(`[LanguageGuard] ${providerStage.name} failed for stage ${options.stage}: ${error.message}`);
    }
  });
}

/** * Generate exam with language guard pipeline
 * @param {Object} params
 * @param {string} params.task - 'generate' | 'repair' | 'explain'
 * @param {string} params.model - model name
 * @param {string} params.prompt - user prompt
 * @param {string} params.targetLanguage - 'JA' | 'ZH' | 'VI'
 * @param {Object} params.schema - expected JSON schema
 * @param {number} params.maxLoops - max verify->patch loops (default 3)
 */
async function generateWithLanguageGuard({ task = 'generate', model, prompt, targetLanguage, schema, maxLoops = 3 }) {
  const roleConfigs = {
    generate: { system: GENERATE_SYSTEM, temperature: 0.3, maxTokens: 16384 },
    repair: { system: PATCH_SYSTEM, temperature: 0, maxTokens: 8192 },
    explain: { system: GENERATE_SYSTEM, temperature: 0.2, maxTokens: 8192 },
  };
  const roleConfig = roleConfigs[task] || roleConfigs.generate;
  const loopLimit = Math.max(1, Math.min(3, Number.parseInt(maxLoops, 10) || 3));

  // Stage 1: Generate
  let result;
  try {
    result = await callLanguageGuardWithFallback({
      stage: 'generate',
      model,
      prompt,
      systemPrompt: roleConfig.system,
      temperature: roleConfig.temperature,
      maxTokens: roleConfig.maxTokens,
      expectJson: true,
    });
  } catch (error) {
    return { success: false, error: `Generation failed: ${error.message}`, provider: null, loops: 0 };
  }

  let currentOutput;
  try {
    currentOutput = JSON.parse(extractJsonLoose(result.text));
  } catch (error) {
    return { success: false, error: `Generation returned invalid JSON: ${error.message}`, provider: result.provider, loops: 0, raw: result.text };
  }

  // Stage 2-4: Language Guard Verify -> Targeted Patch (max 3 loops)
  for (let loop = 0; loop < loopLimit; loop++) {
    const guardInput = {
      exam: currentOutput,
      targetLanguage,
      schema,
    };

    let guardResult;
    try {
      guardResult = await callLanguageGuardWithFallback({
        stage: 'verify',
        model: model, // same model or guard-specific model
        prompt: JSON.stringify(guardInput),
        systemPrompt: LANGUAGE_GUARD_SYSTEM,
        temperature: 0,
        maxTokens: 8192,
        expectJson: true,
      });
    } catch (error) {
      return { success: false, error: `Guard verify failed: ${error.message}`, provider: result.provider, loops: loop + 1, output: currentOutput };
    }

    let guard;
    try {
      guard = JSON.parse(extractJsonLoose(guardResult.text));
    } catch (error) {
      return { success: false, error: `Guard returned invalid JSON: ${error.message}`, provider: guardResult.provider, loops: loop + 1, output: currentOutput, raw: guardResult.text };
    }

    if (guard.pass) {
      return {
        success: true,
        output: currentOutput,
        provider: result.provider,
        loops: loop + 1,
        guardSummary: guard.summary,
      };
    }

    // Stage 3: Patch only failing fields
    const issues = guard.issues || [];
    const patchInput = {
      exam: currentOutput,
      issues,
      targetLanguage,
      schema,
    };

    let patchResult;
    try {
      patchResult = await callLanguageGuardWithFallback({
        stage: 'patch',
        model: model,
        prompt: JSON.stringify(patchInput),
        systemPrompt: PATCH_SYSTEM,
        temperature: 0.1,
        maxTokens: 16384,
        expectJson: true,
      });
    } catch (error) {
      return { success: false, error: `Patch failed: ${error.message}`, provider: guardResult.provider, loops: loop + 1, output: currentOutput, issues };
    }

    try {
      currentOutput = JSON.parse(extractJsonLoose(patchResult.text));
    } catch (error) {
      return { success: false, error: `Patch returned invalid JSON: ${error.message}`, provider: patchResult.provider, loops: loop + 1, output: currentOutput, issues, raw: patchResult.text };
    }
  }

  return { success: false, error: `Max loops (${loopLimit}) reached without passing guard`, provider: result.provider, loops: loopLimit, output: currentOutput };
}

async function verifyAndPatchMondai({ mondaiList, targetLanguage, schema, model, maxLoops = 3 }) {
  let current = mondaiList;
  const loopLimit = Math.max(1, Math.min(3, Number.parseInt(maxLoops, 10) || 3));

  for (let loop = 0; loop < loopLimit; loop++) {
    const guardInput = {
      exam: current,
      targetLanguage,
      schema,
      instruction: 'Verify this exam JSON. Check target language, JSON schema, mondai format, and hallucination. Return pass/fail with issues.',
    };

    let guardResult;
    try {
      guardResult = await callLanguageGuardWithFallback({
        stage: 'verify',
        model,
        prompt: JSON.stringify(guardInput),
        systemPrompt: LANGUAGE_GUARD_SYSTEM,
        temperature: 0,
        maxTokens: 8192,
        expectJson: true,
      });
    } catch (error) {
      return { success: false, error: `Guard verify failed: ${error.message}`, loops: loop + 1, output: current };
    }

    let guard;
    try {
      guard = JSON.parse(extractJsonLoose(guardResult.text));
    } catch (error) {
      return { success: false, error: `Guard returned invalid JSON: ${error.message}`, loops: loop + 1, output: current, raw: guardResult.text };
    }

    if (guard.pass) {
      return { success: true, output: current, loops: loop + 1, provider: guardResult.provider, guardSummary: guard.summary };
    }

    const issues = guard.issues || [];
    const patchInput = {
      exam: current,
      issues,
      targetLanguage,
      schema,
      instruction: 'Patch only the fields listed in issues. Preserve all other fields exactly. Output full corrected JSON.',
    };

    let patchResult;
    try {
      patchResult = await callLanguageGuardWithFallback({
        stage: 'patch',
        model,
        prompt: JSON.stringify(patchInput),
        systemPrompt: PATCH_SYSTEM,
        temperature: 0.1,
        maxTokens: 16384,
        expectJson: true,
      });
    } catch (error) {
      return { success: false, error: `Patch failed: ${error.message}`, loops: loop + 1, output: current, issues };
    }

    try {
      current = JSON.parse(extractJsonLoose(patchResult.text));
    } catch (error) {
      return { success: false, error: `Patch returned invalid JSON: ${error.message}`, loops: loop + 1, output: current, issues, raw: patchResult.text };
    }
  }

  return { success: false, error: `Max loops (${loopLimit}) reached without passing guard`, loops: loopLimit, output: current };
}

module.exports = {
  generateWithLanguageGuard,
  verifyAndPatchMondai,
  GENERATE_SYSTEM,
  LANGUAGE_GUARD_SYSTEM,
  PATCH_SYSTEM,
};
