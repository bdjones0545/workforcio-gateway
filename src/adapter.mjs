import { createHermesAdapter } from './hermes-adapter.mjs';
import { createGenericCliAdapter } from './generic-cli-adapter.mjs';
import { createOpenClawAdapter } from './openclaw-adapter.mjs';

export function createAdapter(config = {}) {
  const adapter = config.adapter ?? { type: 'hermes', executable: config.hermesPath };
  if (adapter.type === 'hermes') return createHermesAdapter({ executable: adapter.executable ?? '/usr/local/bin/hermes', shareFiles: config.shareAgentFiles !== false, shareSchedules: config.shareAgentSchedules !== false });
  if (adapter.type === 'openclaw') return createOpenClawAdapter({ executable: adapter.executable ?? 'openclaw' });
  if (adapter.type === 'generic-cli') return createGenericCliAdapter(adapter);
  throw new Error('ADAPTER_TYPE_UNSUPPORTED');
}
