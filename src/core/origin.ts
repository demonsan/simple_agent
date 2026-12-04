// Origin gate shared by Policy and WorkerProfile changes (DESIGN.md §1.2.6, §3.5.3, §5.2.1).

export const HUMAN_SOURCES = ['console', 'web', 'pi-web-ui'] as const;
export type HumanSource = (typeof HUMAN_SOURCES)[number];

export class OriginError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'OriginError';
  }
}

export interface TriggerOrigin {
  id: string;
  sourceId: string;
  human: boolean;
}

/** Only explicit human triggers from a local console/web surface may change Policy or WorkerProfiles. */
export function assertHumanLocalTrigger(trigger: TriggerOrigin): asserts trigger is TriggerOrigin & {
  sourceId: HumanSource;
} {
  if (!(HUMAN_SOURCES as readonly string[]).includes(trigger.sourceId) || trigger.human !== true) {
    throw new OriginError(
      `trigger ${trigger.id} (source "${trigger.sourceId}", human=${String(trigger.human)}) may not change policy or profiles`,
    );
  }
}
