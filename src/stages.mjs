import { stepCost } from './costs.mjs';

// Every concurrent operation owns its billing callback and error context.
// Capture reported charges even if later validation or writing a file fails.
export async function runStage(ctx, fields, work) {
  const { log, costs, signal, opts } = ctx;
  if (opts.dry) return log('plan', fields);
  signal?.throwIfAborted();
  let cost = fields.action === 'request' ? stepCost(fields.provider) : { costUsd: 0, costSource: 'free' };
  const onCost = usage => { cost = stepCost(fields.provider, usage); };
  log('stage_start', fields);
  try {
    const detail = await work(onCost);
    log('stage_done', { ...fields, ...detail, ...cost });
  } catch (error) {
    // Never attach the input audio or the API response to logs.
    error.step = { ...fields, ...cost };
    log('stage_failed', { ...error.step, code: error.code ?? 'FAILED', status: error.status });
    throw error;
  } finally {
    costs.push(cost);
  }
}
