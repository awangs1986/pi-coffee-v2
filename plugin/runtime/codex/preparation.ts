// Used only while reconstructing a task during takeover or a handoff Fork.
// Never apply these settings to an ordinary prompt or the user's saved model.
export const codexPreparation = {
  model: {provider: 'codex', id: 'gpt-6.1-sol'},
  thinkingLevel: 'medium'
} as const;
