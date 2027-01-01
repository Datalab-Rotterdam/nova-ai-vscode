import { describe, expect, it } from 'vitest';
import { AcpAgentService } from '../src/acp/AcpAgentService';
import { Diagnostics } from '../src/core/diagnostics';

describe('AcpAgentService', () => {
  it('defaults the engine to the builtin loop', () => {
    // The mock vscode workspace returns the setting's default value.
    expect(AcpAgentService.engineEnabled()).toBe(false);
  });

  it('reports itself disabled when the setting is not acp', () => {
    process.env.nova_agent_engine_test = 'builtin';
    expect(AcpAgentService.engineEnabled()).toBe(false);
  });

  it('constructs without starting a process', () => {
    const service = new AcpAgentService({ getApiKey: async () => undefined }, new Diagnostics());
    expect(() => service.dispose()).not.toThrow();
  });
});
