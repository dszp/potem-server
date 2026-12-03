// The settings relay's transport on Cloudflare: the service binding
// ADAPTER_<ID> to the adapter Worker's relay entrypoint (<Id>Relay), which
// scripts/deployment renders from a server deployment's `adapters`. The
// binding is the authentication; the adapter has no public way in.
import type { AdapterTransport } from "@potem/core/ports";

interface ServiceBinding {
  fetch(req: Request): Promise<Response>;
}

export const adapterBindingName = (id: string) => `ADAPTER_${id.toUpperCase()}`;

export function cloudflareAdapterTransport(env: Env): AdapterTransport {
  return async (id, req) => {
    const binding = (env as unknown as Record<string, unknown>)[adapterBindingName(id)] as Partial<ServiceBinding> | undefined;
    // Not bound in this deployment: the relay answers adapter_unavailable.
    if (typeof binding?.fetch !== "function") throw new Error(`no service binding ${adapterBindingName(id)}`);
    return binding.fetch(req);
  };
}
