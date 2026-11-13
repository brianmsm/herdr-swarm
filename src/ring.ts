/**
 * `bytes` as UTF-8 text when its start may be a cut through a character: the continuation
 * bytes a cut leaves at the head (at most three) are dropped, not decoded as U+FFFD each.
 */
export function decodeTail(bytes: Buffer): string {
  let start = 0;
  while (start < 3 && start < bytes.length && (bytes[start]! & 0xc0) === 0x80) start++;
  return bytes.subarray(start).toString("utf8");
}

/** A byte ring buffer that keeps the last `capacity` bytes written. */
export class RingBuffer {
  private chunks: Buffer[] = [];
  private size = 0;
  private dropped = false;

  private readonly capacity: number;

  constructor(capacity: number) {
    this.capacity = capacity;
  }

  append(chunk: Buffer | string): void {
    const buf = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
    this.chunks.push(buf);
    this.size += buf.length;
    while (this.size > this.capacity && this.chunks.length > 0) {
      this.dropped = true;
      const head = this.chunks[0]!;
      const excess = this.size - this.capacity;
      if (head.length <= excess) {
        this.chunks.shift();
        this.size -= head.length;
      } else {
        this.chunks[0] = head.subarray(excess);
        this.size -= excess;
      }
    }
  }

  get length(): number {
    return this.size;
  }

  /** Whether bytes were ever dropped from the front. */
  get truncated(): boolean {
    return this.dropped;
  }

  toString(): string {
    return decodeTail(Buffer.concat(this.chunks));
  }

  /** The last `maxBytes` bytes as a trimmed string, for error reports. */
  tail(maxBytes = 2048): string {
    const all = Buffer.concat(this.chunks);
    const slice = all.length > maxBytes ? all.subarray(all.length - maxBytes) : all;
    return decodeTail(slice).trim();
  }
}
