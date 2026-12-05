// JSON lines on stdout. Callers pass only fields they chose; nothing here serialises a request, a body,
// a header or a query string, because those are where keys, tokens and codes travel.
export type LogSink = (line: string) => void;

export class Logger {
  constructor(private readonly sink: LogSink = (l) => process.stdout.write(l + "\n")) {}

  info(event: string, fields: Record<string, string | number | boolean | null> = {}): void {
    this.sink(JSON.stringify({ ts: new Date().toISOString(), level: "info", event, ...fields }));
  }

  warn(event: string, fields: Record<string, string | number | boolean | null> = {}): void {
    this.sink(JSON.stringify({ ts: new Date().toISOString(), level: "warn", event, ...fields }));
  }

  // An error's message can quote its input (JSON.parse does), and the input may be a key. Only the
  // error's type, code and our own stack frames are kept.
  error(event: string, err: unknown): void {
    const e = err as { name?: string; code?: string; stack?: string };
    const frames = (e?.stack ?? "")
      .split("\n")
      .filter((l) => l.trimStart().startsWith("at "))
      .slice(0, 4)
      .map((l) => l.trim())
      .join(" | ");
    this.sink(
      JSON.stringify({
        ts: new Date().toISOString(),
        level: "error",
        event,
        error: e?.name ?? "Error",
        code: typeof e?.code === "string" ? e.code : null,
        frames,
      }),
    );
  }
}
