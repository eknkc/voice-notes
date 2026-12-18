const ENDPOINT = 'https://openrouter.ai/api/v1/chat/completions';

export async function complete(payload, apiKey, signal, onCost) {
  const timeout = AbortSignal.timeout(360_000);
  const abort = signal ? AbortSignal.any([signal, timeout]) : timeout;
  let response, json;
  try {
    response = await fetch(ENDPOINT, {
      method: 'POST', signal: abort, redirect: 'error',
      headers: { Authorization: 'Bearer ' + apiKey, 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    if (response.ok) json = await response.json();
    else await response.body?.cancel();
  } catch {
    if (abort.aborted) throw new Error(timeout.aborted ? 'OpenRouter summary timed out' : 'Summary cancelled');
    throw new Error(response ? 'Invalid summary response from OpenRouter' : 'OpenRouter summary request failed');
  }
  if (!response.ok) {
    throw Object.assign(new Error('OpenRouter summary failed (HTTP ' + response.status + ')'),
      { code: 'HTTP_ERROR', status: response.status });
  }
  // Incomplete output can still be billed.
  onCost?.({ cost: json?.usage?.cost });
  const choice = json?.choices?.[0];
  const text = choice?.message?.content;
  if (json?.error || choice?.finish_reason !== 'stop' || typeof text !== 'string' || !text.trim()) {
    throw new Error('Missing or incomplete summary from OpenRouter. Check the model and transcript length.');
  }
  return { model: json.model ?? payload.model, usage: json.usage, text: text.trim() };
}
