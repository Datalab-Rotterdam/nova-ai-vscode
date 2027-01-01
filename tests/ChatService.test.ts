import { describe, expect, it } from 'vitest';
import { chatServiceInternals } from '../src/chat/ChatService';

describe('chatServiceInternals', () => {
  describe('TOOL_ROUND_LIMIT_INSTRUCTION', () => {
    it('tells the model to stop calling tools and write a final report', () => {
      expect(chatServiceInternals.TOOL_ROUND_LIMIT_INSTRUCTION).toContain('final answer');
      expect(chatServiceInternals.TOOL_ROUND_LIMIT_INSTRUCTION).toContain('report');
      expect(chatServiceInternals.TOOL_ROUND_LIMIT_INSTRUCTION).toContain('next steps');
    });
  });

  describe('resolveRoundStates', () => {
    it('runs one final round after the configured tool rounds', () => {
      expect(chatServiceInternals.resolveRoundStates(2)).toEqual(['normal', 'normal', 'final']);
    });

    it('is unlimited (never final) when the cap is zero', () => {
      expect(chatServiceInternals.resolveRoundStates(0)).toBe('unlimited');
    });

    it('allows at least one tool round and one final round', () => {
      expect(chatServiceInternals.resolveRoundStates(1)).toEqual(['normal', 'final']);
    });
  });
});
