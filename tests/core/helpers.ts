import type { TriggerOrigin } from '../../src/core/origin';

export const human = (id = 't-human', sourceId = 'console'): TriggerOrigin => ({ id, sourceId, human: true });
export const github = (id = 't-gh'): TriggerOrigin => ({ id, sourceId: 'github', human: false });
