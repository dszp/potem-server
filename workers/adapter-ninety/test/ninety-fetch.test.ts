import { describe, expect, it } from "vitest";
import { createNinetyClient } from "@potem/ninety/client";

// The client's request options must be ones this runtime accepts. The unit
// tests stub fetch on Node, where redirect: "error" is valid; workerd refuses
// it in fetch and in new Request, so every Ninety call failed as "network"
// on Cloudflare. Building a Request here runs workerd's own validation.
describe("the Ninety client on workerd", () => {
  it("sends requests workerd accepts", async () => {
    const c = createNinetyClient({
      token: "made-up-token",
      fetch: async (url, init) => {
        new Request(url, init);
        return new Response("{}", { status: 401 });
      },
    });
    await expect(c.usersByEmail("owner@example.com")).rejects.toMatchObject({ code: "unauthorized" });
  });
});
