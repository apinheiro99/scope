import test from "node:test";
import assert from "node:assert/strict";
import { readTunnelState } from "../../../web/src/lib/tunnel-status.ts";

const answering = (status: number) => async (url: string) => {
  assert.equal(url, "http://tunnel.test:8081/readyz");
  return new Response(null, { status });
};

test("the tunnel is on when its health server says ready", async () => {
  assert.equal(await readTunnelState("http://tunnel.test:8081", answering(200)), "on");
});

test("a health server that answers but is not ready is reported as not ready", async () => {
  assert.equal(await readTunnelState("http://tunnel.test:8081", answering(503)), "not-ready");
});

test("no health server means the tunnel is off", async () => {
  const refused = async () => {
    throw new TypeError("fetch failed");
  };
  assert.equal(await readTunnelState("http://tunnel.test:8081", refused), "off");
});
