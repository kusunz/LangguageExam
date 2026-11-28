const { callNineRouterMultiKey } = require('./ninerouter-pool');
const { callOpenRouter } = require('./openrouter');
const { callNIM } = require('./nim');
const { callGeminiText } = require('./gemini');

async function callLLMWithFallback({
  stages,
  stage,
  prompt,
  systemPrompt,
  temperature,
  maxTokens,
  timeoutMs,
  reasoning,
  fetchImpl,
  includeRaw,
  expectJson = true,
  geminiApiKey,
  useStageGeminiApiKey = true,
  combineSystemPromptForGemini = false,
  annotateResult = true,
  noProvidersMessage = 'No configured LLM providers',
  onProviderError
}) {
  if (!Array.isArray(stages) || stages.length === 0) {
    throw new Error(noProvidersMessage);
  }

  let lastError;
  for (const providerStage of stages) {
    const provider = providerStage.provider || providerStage.name;
    const requestOptions = {
      prompt,
      model: providerStage.model,
      maxTokens,
      temperature,
      timeoutMs,
      reasoning,
      fetchImpl,
      includeRaw,
      useReasoning: providerStage.useReasoning,
      systemPrompt: providerStage.systemPrompt || systemPrompt
    };

    try {
      let result;
      if (provider === '9router') {
        result = await callNineRouterMultiKey({
          ...requestOptions,
          expectJson: providerStage.jsonFormat === false ? false : expectJson
        });
      } else if (provider === 'openrouter') {
        result = await callOpenRouter({ ...requestOptions, expectJson });
      } else if (provider === 'nim') {
        result = await callNIM({ ...requestOptions, expectJson });
      } else if (provider === 'gemini') {
        result = await callGeminiText({
          ...requestOptions,
          prompt: combineSystemPromptForGemini && requestOptions.systemPrompt
            ? `${requestOptions.systemPrompt}\n\n${prompt}`
            : prompt,
          apiKey: useStageGeminiApiKey ? providerStage.apiKey : geminiApiKey
        });
      } else {
        throw new Error(`Unsupported LLM provider: ${provider}`);
      }

      return annotateResult
        ? { ...result, provider, model: providerStage.model, stage }
        : result;
    } catch (error) {
      lastError = error;
      if (typeof onProviderError === 'function') {
        onProviderError(error, providerStage, provider);
      }
    }
  }

  throw lastError || new Error(`All providers failed for stage ${stage}`);
}

module.exports = { callLLMWithFallback };
