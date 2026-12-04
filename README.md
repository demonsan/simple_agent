# simple_agent

SuperAgent control plane for ATOMLowering end-to-end inference optimization, running on Pi 1.6.0 and Windows PowerShell. The design is in `docs/DESIGN.md`.

## Status

Milestone M1 is implemented: the pure domain core (`src/core`), the `node:sqlite` store and the durable effects queue (`src/store`). The Pi RPC executor, CLI, GitHub and GPU sources, and the web panel follow in M2–M4.

## Development

Requires Node.js 24.10.0 or newer, because the store uses `DatabaseSync.setAuthorizer`.

```powershell
npm install
npm run typecheck
npm test
```
