import type { ModelResponse } from '@datalabrotterdam/nova-sdk';

export type ToolCallingSupport = 'unknown' | 'supported' | 'unsupported';
export type ConnectionHealth = 'signedOut' | 'connected' | 'degraded';

export interface AccountSummary {
  providerNames: string[];
  modelCount: number;
  validatedAt: string;
  baseUrl: string;
}

export interface SessionSnapshot {
  /** Signed in, with a Nova account or an API key. */
  hasApiKey: boolean;
  signInMethod?: 'nova' | 'apiKey';
  novaAccount?: { email?: string; name?: string };
  connectionHealth: ConnectionHealth;
  lastError?: string;
  accountSummary?: AccountSummary;
  selectedModelId?: string;
  toolCallingSupport: ToolCallingSupport;
}

export interface LanguageModelInfo extends Readonly<{
  id: string;
  name: string;
  family: string;
  version: string;
  tooltip?: string;
  detail?: string;
  maxInputTokens: number;
  maxOutputTokens: number;
  capabilities: {
    imageInput?: boolean;
    toolCalling?: boolean | number;
  };
}> {
  readonly raw: ModelResponse;
}

