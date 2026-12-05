import assert from "node:assert/strict";
import http from "node:http";
import net from "node:net";
import type { AddressInfo } from "node:net";
import { after, before, describe, it } from "node:test";
import { ProxyAgent, fetch as ufetch } from "undici";
import { parseProxyUrl, startForwarder } from "../src/forwarder.js";

const USER = "user-1";
const PASS = "p@ss:w/rd";

// An authenticating HTTP proxy, like the one a connection string points at.
async function startAuthProxy(): Promise<{ port: number; seen: string[]; close(): Promise<void> }> {
  const seen: string[] = [];
  const expected = "Basic " + Buffer.from(`${USER}:${PASS}`).toString("base64");
  const server = http.createServer((req, res) => {
    seen.push(`${req.method} ${req.url} auth=${req.headers["proxy-authorization"] === expected}`);
    if (req.headers["proxy-authorization"] !== expected) {
      res.writeHead(407, { "Proxy-Authenticate": 'Basic realm="x"' });
      return res.end();
    }
    const target = new URL(req.url!);
    const out = http.request({ host: target.hostname, port: target.port, path: target.pathname, method: req.method, headers: { "x-via": "auth-proxy" } }, (r) => {
      res.writeHead(r.statusCode!, r.headers);
      r.pipe(res);
    });
    req.pipe(out);
  });
  server.on("connect", (req, socket: net.Socket, head) => {
    seen.push(`CONNECT ${req.url} auth=${req.headers["proxy-authorization"] === expected}`);
    if (req.headers["proxy-authorization"] !== expected) {
      socket.end("HTTP/1.1 407 Proxy Authentication Required\r\n\r\n");
      return;
    }
    const [host, port] = req.url!.split(":");
    const up = net.connect(Number(port), host, () => {
      socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      if (head.length) up.write(head);
      up.pipe(socket);
      socket.pipe(up);
    });
    up.on("error", () => socket.destroy());
    socket.on("error", () => up.destroy());
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  return {
    port: (server.address() as AddressInfo).port,
    seen,
    close: () =>
      new Promise((r) => {
        server.closeAllConnections();
        server.close(() => r());
      }),
  };
}

describe("local forwarder", () => {
  let target: http.Server;
  let targetPort: number;
  let proxy: Awaited<ReturnType<typeof startAuthProxy>>;

  before(async () => {
    target = http.createServer((req, res) => res.end(`hello ${req.headers["x-via"] ?? "direct"}`));
    await new Promise<void>((r) => target.listen(0, "127.0.0.1", () => r()));
    targetPort = (target.address() as AddressInfo).port;
    proxy = await startAuthProxy();
  });
  after(async () => {
    target.closeAllConnections();
    await new Promise((r) => target.close(r));
    await proxy.close();
  });

  it("parses the connection URL from ipvrent_connection", () => {
    const u = parseProxyUrl(`http://${encodeURIComponent(USER)}:${encodeURIComponent(PASS)}@gw.example.test:8000`);
    assert.deepEqual(u, { host: "gw.example.test", port: 8000, username: USER, password: PASS });
    assert.throws(() => parseProxyUrl("socks5://u:p@h:1"));
    assert.throws(() => parseProxyUrl("http://h:1"));
  });

  it("tunnels CONNECT and adds the credentials the client does not have", async () => {
    const fwd = await startForwarder({ host: "127.0.0.1", port: proxy.port, username: USER, password: PASS });
    try {
      // undici's ProxyAgent always tunnels with CONNECT - the path a browser takes for https.
      const res = await ufetch(`http://127.0.0.1:${targetPort}/x`, { dispatcher: new ProxyAgent(fwd.url) });
      assert.equal(await res.text(), "hello direct");
      assert.ok(proxy.seen.some((s) => s === `CONNECT 127.0.0.1:${targetPort} auth=true`));
      assert.equal(fwd.stats.tunnels, 1);
    } finally {
      await fwd.close();
    }
  });

  it("forwards absolute-form plain HTTP requests with credentials", async () => {
    const fwd = await startForwarder({ host: "127.0.0.1", port: proxy.port, username: USER, password: PASS });
    try {
      const body = await new Promise<string>((resolve, reject) => {
        const req = http.request({ host: "127.0.0.1", port: fwd.port, path: `http://127.0.0.1:${targetPort}/plain`, method: "GET" }, (res) => {
          let d = "";
          res.on("data", (c) => (d += c));
          res.on("end", () => resolve(d));
        });
        req.on("error", reject);
        req.end();
      });
      assert.equal(body, "hello auth-proxy");
    } finally {
      await fwd.close();
    }
  });

  it("turns an upstream 407 into 502 so the browser never prompts", async () => {
    const fwd = await startForwarder({ host: "127.0.0.1", port: proxy.port, username: USER, password: "wrong" });
    try {
      const status = await new Promise<string>((resolve, reject) => {
        const s = net.connect(fwd.port, "127.0.0.1", () => s.write(`CONNECT 127.0.0.1:${targetPort} HTTP/1.1\r\nHost: x\r\n\r\n`));
        s.once("data", (d) => {
          resolve(d.toString().split("\r\n")[0]!);
          s.destroy();
        });
        s.on("error", reject);
      });
      assert.equal(status, "HTTP/1.1 502 Bad Gateway");
    } finally {
      await fwd.close();
    }
  });

  it("listens on loopback only, refuses origin-form requests and malformed CONNECT targets", async () => {
    const fwd = await startForwarder({ host: "127.0.0.1", port: proxy.port, username: USER, password: PASS });
    try {
      assert.match(fwd.url, /^http:\/\/127\.0\.0\.1:\d+$/);
      const page = await fetch(`${fwd.url}/`);
      assert.equal(page.status, 400);
      const reply = await new Promise<string>((resolve, reject) => {
        const s = net.connect(fwd.port, "127.0.0.1", () => s.write("CONNECT evil.example:443/x?y HTTP/1.1\r\nHost: x\r\n\r\n"));
        s.once("data", (d) => {
          resolve(d.toString().split("\r\n")[0]!);
          s.destroy();
        });
        s.on("error", reject);
      });
      assert.match(reply, /^HTTP\/1\.1 400/);
    } finally {
      await fwd.close();
    }
  });
});
