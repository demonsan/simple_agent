// Engine facade: one persistent state, four role-scoped views of it.
//   router  - Router tools (routing, campaigns, profile/policy proposals)
//   worker  - one ticket's Worker tools (`worker(ticketId)`: bound to that ticket)
//   people  - the CLI / web surface (out-of-band approval, ticket control)
//   system  - the daemon's runtime (effect handlers, executor events, recovery)
import { EngineCore, type EngineOptions } from './core';
import { PeopleApi } from './people-api';
import { RouterApi } from './router-api';
import { SystemApi } from './system-api';
import { WorkerApi } from './worker-api';

export class Engine {
  readonly core: EngineCore;
  readonly router: RouterApi;
  readonly people: PeopleApi;
  readonly system: SystemApi;

  constructor(opts: EngineOptions) {
    this.core = new EngineCore(opts);
    this.router = new RouterApi(this.core);
    this.people = new PeopleApi(this.core);
    this.system = new SystemApi(this.core);
  }

  /** A Worker view bound to `ticketId` (which must exist). */
  worker(ticketId: string): WorkerApi {
    this.core.ticket(ticketId);
    return new WorkerApi(this.core, ticketId);
  }
}

export { EngineError, EFFECT } from './types';
export type { EngineOptions } from './core';
export type { GpuTopology } from './persist';
