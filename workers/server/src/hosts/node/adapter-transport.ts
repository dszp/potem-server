// The settings relay's transport on Node: the adapter runs in this process
// and registers its relay here (the Node adapter host). An adapter that
// hasn't registered is unreachable, and the relay answers adapter_unavailable.
import type { AdapterTransport } from "@potem/core/ports";

export type AdapterRelay = (req: Request) => Promise<Response>;

export function inProcessAdapters(): { transport: AdapterTransport; register: (id: string, relay: AdapterRelay) => void } {
  const relays = new Map<string, AdapterRelay>();
  return {
    transport: async (id, req) => {
      const relay = relays.get(id);
      if (!relay) throw new Error(`adapter ${id} is not running in this process`);
      return relay(req);
    },
    register: (id, relay) => void relays.set(id, relay),
  };
}
