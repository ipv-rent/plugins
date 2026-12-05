import { createCipheriv, createDecipheriv, createHash, createHmac, hkdfSync, randomBytes, timingSafeEqual } from "node:crypto";

interface Key {
  id: number;
  secret: Buffer;
}

// Everything the server hands out - tokens, authorization codes, the sign-in form's state, client ids
// - is sealed or signed with keys derived from one secret, so the server keeps no database. The first
// secret seals; the others only open, which lets an operator rotate the secret without signing every
// user out at once.
export class Keyring {
  private readonly keys: Key[];

  constructor(secrets: string[]) {
    if (secrets.length === 0) throw new Error("At least one secret is required.");
    this.keys = secrets.map((s) => ({
      id: createHash("sha256").update(s).digest()[0]!,
      secret: Buffer.from(s, "utf8"),
    }));
  }

  // One derived key per purpose: a value sealed as a refresh token cannot be opened as an access token
  // or an authorization code even if someone swaps the prefix.
  private derive(key: Key, purpose: string): Buffer {
    return Buffer.from(hkdfSync("sha256", key.secret, "ipvrent-mcp", purpose, 32));
  }

  seal(purpose: string, payload: unknown): string {
    const key = this.keys[0]!;
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", this.derive(key, purpose), iv);
    cipher.setAAD(Buffer.from(purpose));
    const ct = Buffer.concat([cipher.update(JSON.stringify(payload), "utf8"), cipher.final()]);
    return Buffer.concat([Buffer.from([key.id]), iv, ct, cipher.getAuthTag()]).toString("base64url");
  }

  open<T>(purpose: string, sealed: string): T | null {
    let raw: Buffer;
    try {
      raw = Buffer.from(sealed, "base64url");
    } catch {
      return null;
    }
    if (raw.length < 1 + 12 + 16 + 2) return null;
    const id = raw[0];
    const iv = raw.subarray(1, 13);
    const tag = raw.subarray(raw.length - 16);
    const ct = raw.subarray(13, raw.length - 16);
    for (const key of this.keys) {
      if (key.id !== id) continue;
      try {
        const d = createDecipheriv("aes-256-gcm", this.derive(key, purpose), iv);
        d.setAAD(Buffer.from(purpose));
        d.setAuthTag(tag);
        const plain = Buffer.concat([d.update(ct), d.final()]).toString("utf8");
        return JSON.parse(plain) as T;
      } catch {
        // wrong key with a colliding id, or tampered - try the next one
      }
    }
    return null;
  }

  /** Non-secret names of the secrets, sealing one first: they tie a recorded key to the secret that sealed it. */
  fingerprints(): string[] {
    return this.keys.map((k) => fingerprint(k.secret.toString("utf8")));
  }

  mac(purpose: string, data: string): string {
    return this.macWith(this.keys[0]!, purpose, data);
  }

  verifyMac(purpose: string, data: string, mac: string): boolean {
    const given = Buffer.from(mac);
    return this.keys.some((k) => {
      const expected = Buffer.from(this.macWith(k, purpose, data));
      return expected.length === given.length && timingSafeEqual(expected, given);
    });
  }

  private macWith(key: Key, purpose: string, data: string): string {
    return createHmac("sha256", this.derive(key, `mac:${purpose}`)).update(data).digest("base64url");
  }
}

export function fingerprint(secret: string): string {
  return createHash("sha256").update(`ipvrent-mcp:fingerprint:${secret}`).digest("hex").slice(0, 16);
}

export function sha256hex(data: string): string {
  return createHash("sha256").update(data).digest("hex");
}

export function sha256b64(data: string): string {
  return createHash("sha256").update(data).digest("base64url");
}

export function randomId(bytes = 16): string {
  return randomBytes(bytes).toString("base64url");
}

export function safeEqual(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}
