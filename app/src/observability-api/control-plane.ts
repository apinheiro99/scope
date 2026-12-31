// src/observability-api/control-plane.ts — status of the always-available control plane (API / Web / MCP), reported SEPARATELY from the stoppable
// work modules (Taiga SCOPE Story #749 / Task #763, ADR-0075 RC-14). These components are not rows of runtime_modules, are never in a Stop
// snapshot and have no desired state: there is nothing here to toggle. Only the API process holds the database (lazily, released when idle or
// fenced); the Web app reaches data through the API and the MCP server through the API's HTTP client, so neither owns a PostgreSQL handle.
import { dbHandleState } from "./db.ts";

export interface ControlPlaneComponent {
  name: "api" | "web" | "mcp";
  /** always true: the control plane stays reachable during Stop SCOPE and maintenance */
  available: true;
  /** never true: no toggle exists */
  stoppable: false;
  holdsDatabase: boolean;
  database: ReturnType<typeof dbHandleState> | null;
}

export interface ControlPlaneStatus { kind: "control_plane"; stoppable: false; components: ControlPlaneComponent[] }

export function controlPlaneStatus(): ControlPlaneStatus {
  return {
    kind: "control_plane",
    stoppable: false,
    components: [
      { name: "api", available: true, stoppable: false, holdsDatabase: true, database: dbHandleState() },
      { name: "web", available: true, stoppable: false, holdsDatabase: false, database: null },
      { name: "mcp", available: true, stoppable: false, holdsDatabase: false, database: null },
    ],
  };
}
