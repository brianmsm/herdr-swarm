/** A byte ring buffer that keeps the last `capacity` bytes written. */
export class RingBuffer {
  private chunks: Buffer[] = [];
  private size = 0;

  private readonly capacity: number;

  constructor(capacity: number) {
    this.capacity = capacity;
  }

  append(chunk: Buffer | string): void {
    const buf = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
    this.chunks.push(buf);
    this.size += buf.length;
    while (this.size > this.capacity && this.chunks.length > 0) {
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

  toString(): string {
    return Buffer.concat(this.chunks).toString("utf8").replace(/^�/, "");
  }

  /** The last `maxBytes` bytes as a trimmed string, for error reports. */
  tail(maxBytes = 2048): string {
    const all = Buffer.concat(this.chunks);
    const slice = all.length > maxBytes ? all.subarray(all.length - maxBytes) : all;
    return slice.toString("utf8").replace(/^�/, "").trim();
  }
}
