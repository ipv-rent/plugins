import http from "node:http";
import net from "node:net";
import type { Duplex } from "node:stream";

export interface UpstreamProxy {
  host: string;
  port: number;
  username: string;
  password: string;
}

export interface Forwarder {
  /** Local port, always on 127.0.0.1. */
  port: number;
  /** `http://127.0.0.1:<port>` - what a browser or tool is pointed at. */
  url: string;
  upstreamHost: string;
  stats: { tunnels: number; requests: number; failures: number };
  close(): Promise<void>;
}

// Chrome and Playwright MCP take a proxy server on the command line but no proxy credentials, and
// Playwriter drives a browser the agent did not launch. A credential-free proxy on loopback that adds
// the credentials on the way out is what makes an authenticated proxy usable by all of them.
//
// It listens on 127.0.0.1 only and that is not configurable: on any other interface it would be an
// open proxy spending the user's traffic. It never logs - the request line of a proxied request is
// the user's browsing, and the upstream credentials pass through here.
export async function startForwarder(upstream: UpstreamProxy, port = 0): Promise<Forwarder> {
  const auth = "Basic " + Buffer.from(`${upstream.username}:${upstream.password}`).toString("base64");
  const stats = { tunnels: 0, requests: 0, failures: 0 };
  const sockets = new Set<net.Socket>();

  const server = http.createServer((req, res) => {
    // Plain-HTTP proxying uses the absolute form (`GET http://host/path`). Anything else is someone
    // talking to us as if we were a web server - for example a web page probing localhost - and gets
    // nothing back that it could use.
    if (!req.url || !/^http:\/\//i.test(req.url)) {
      res.writeHead(400, { "Content-Type": "text/plain", Connection: "close" });
      res.end("This port is a local proxy.\n");
      return;
    }
    stats.requests++;
    const headers: http.OutgoingHttpHeaders = {};
    for (const [name, value] of Object.entries(req.headers)) {
      if (!HOP_BY_HOP.has(name.toLowerCase()) && value !== undefined) headers[name] = value;
    }
    headers["proxy-authorization"] = auth;
    const out = http.request(
      { host: upstream.host, port: upstream.port, method: req.method, path: req.url, headers },
      (upRes) => {
        // A 407 passed through would make the browser ask the person for a password for OUR port.
        if (upRes.statusCode === 407) {
          stats.failures++;
          upRes.resume();
          res.writeHead(502, { "Content-Type": "text/plain" });
          res.end("The upstream proxy rejected the credentials.\n");
          return;
        }
        const resHeaders: http.OutgoingHttpHeaders = {};
        for (const [name, value] of Object.entries(upRes.headers)) {
          if (!HOP_BY_HOP.has(name.toLowerCase()) && value !== undefined) resHeaders[name] = value;
        }
        res.writeHead(upRes.statusCode ?? 502, resHeaders);
        upRes.pipe(res);
      },
    );
    out.setTimeout(60_000, () => out.destroy(new Error("upstream timeout")));
    out.on("error", () => {
      stats.failures++;
      if (!res.headersSent) {
        res.writeHead(502, { "Content-Type": "text/plain" });
        res.end("The upstream proxy could not be reached.\n");
      } else {
        res.destroy();
      }
    });
    req.pipe(out);
  });

  server.on("connect", (req: http.IncomingMessage, client: Duplex, head: Buffer) => {
    const target = req.url ?? "";
    // The target goes into a request line we write ourselves; anything but host:port is refused so a
    // crafted value cannot smuggle extra header lines to the upstream.
    if (!/^[A-Za-z0-9.\-]+:\d{1,5}$/.test(target) && !/^\[[0-9A-Fa-f:.]+\]:\d{1,5}$/.test(target)) {
      client.end("HTTP/1.1 400 Bad Request\r\n\r\n");
      return;
    }
    stats.tunnels++;
    const up = net.connect(upstream.port, upstream.host);
    sockets.add(up);
    up.on("close", () => sockets.delete(up));
    up.setTimeout(60_000, () => up.destroy());

    let buffered = Buffer.alloc(0);
    let established = false;
    const fail = (status: string) => {
      stats.failures++;
      if (!client.destroyed) client.end(`HTTP/1.1 ${status}\r\n\r\n`);
      up.destroy();
    };

    up.on("connect", () => {
      up.write(
        `CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\nProxy-Authorization: ${auth}\r\nProxy-Connection: keep-alive\r\n\r\n`,
      );
    });
    const onData = (chunk: Buffer) => {
      buffered = Buffer.concat([buffered, chunk]);
      const end = buffered.indexOf("\r\n\r\n");
      if (end === -1) {
        if (buffered.length > 16_384) fail("502 Bad Gateway");
        return;
      }
      up.off("data", onData);
      const statusLine = buffered.subarray(0, buffered.indexOf("\r\n")).toString("latin1");
      const code = Number(statusLine.split(" ")[1]);
      if (code !== 200) {
        // Any refusal, 407 included, becomes 502: a 407 from our port would make the browser ask the
        // person for proxy credentials it has no use for.
        fail("502 Bad Gateway");
        return;
      }
      established = true;
      up.setTimeout(0);
      client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      const rest = buffered.subarray(end + 4);
      if (rest.length) client.write(rest);
      if (head.length) up.write(head);
      up.pipe(client);
      client.pipe(up);
    };
    up.on("data", onData);
    up.on("error", () => (established ? client.destroy() : fail("502 Bad Gateway")));
    client.on("error", () => up.destroy());
    client.on("close", () => up.destroy());
  });

  server.on("connection", (s: net.Socket) => {
    sockets.add(s);
    s.on("close", () => sockets.delete(s));
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", () => resolve());
  });
  const address = server.address() as net.AddressInfo;

  return {
    port: address.port,
    url: `http://127.0.0.1:${address.port}`,
    upstreamHost: `${upstream.host}:${upstream.port}`,
    stats,
    close: () =>
      new Promise<void>((resolve) => {
        for (const s of sockets) s.destroy();
        server.close(() => resolve());
      }),
  };
}

// Parse `http://user:pass@host:port` - the `url` that ipvrent_connection returns.
export function parseProxyUrl(raw: string): UpstreamProxy {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    throw new Error("proxy_url is not a valid URL. Use the `url` field from ipvrent_connection.");
  }
  if (u.protocol !== "http:") {
    throw new Error("Only http:// proxy URLs are supported here. Request the connection with protocol http.");
  }
  if (!u.username || !u.password) {
    throw new Error("proxy_url has no username and password.");
  }
  const port = Number(u.port || 80);
  return {
    host: u.hostname.replace(/^\[|\]$/g, ""),
    port,
    username: decodeURIComponent(u.username),
    password: decodeURIComponent(u.password),
  };
}

const HOP_BY_HOP = new Set([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "proxy-connection",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
]);
