import { AgyAcpAdapter } from './agy-acp.mjs';
import { ClaudeInteractiveAdapter } from './claude-interactive.mjs';
import { CodexAppServerAdapter } from './codex-app-server.mjs';
import { OpenCodeAdapter } from './opencode.mjs';
import { OpenCodeSshAdapter } from './opencode-ssh.mjs';

export const engines = Object.freeze(['agy', 'codex', 'claude', 'opencode', 'opencode-ssh']);

export function createAdapterFactory(overrides = {}, { codexIsolatedHome, keyProxy } = {}) {
  const codex = overrides.codex ?? new CodexAppServerAdapter(codexIsolatedHome ? { isolatedCodexHome: codexIsolatedHome } : {});
  const adapters = new Map(Object.entries({
    agy: new AgyAcpAdapter(), codex, claude: new ClaudeInteractiveAdapter(),
    opencode: new OpenCodeAdapter({ keyProxy }), 'opencode-ssh': new OpenCodeSshAdapter({ keyProxy }), ...overrides,
  }));
  return engine => {
    if (!adapters.has(engine)) throw new Error('Unknown engine: ' + engine);
    return adapters.get(engine);
  };
}
