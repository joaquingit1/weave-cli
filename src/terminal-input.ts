import { PassThrough } from "node:stream";
import type { ReadStream } from "node:tty";

export const mouseOn = "\x1b[?1006h\x1b[?1000h\x1b[?1002h";
export const mouseOff = "\x1b[?1002l\x1b[?1000l\x1b[?1006l";
export type PointerEvent = { kind: "press" | "drag" | "release"; x: number; y: number; extend?: boolean };

const pasteStart = Buffer.from("\x1b[200~");
const pasteEnd = Buffer.from("\x1b[201~");
const sgr = Buffer.from("\x1b[<");
const x10 = Buffer.from("\x1b[M");
const oscBackground = Buffer.from("\x1b]11;");
const escape = 0x1b;

function starts(bytes: Buffer, prefix: Buffer) {
  return bytes.subarray(0, prefix.length).equals(prefix);
}

export function terminalInput(
  source: ReadStream, wheel: (delta: number) => void,
  pointer?: (event: PointerEvent) => void, background?: (rgb: string) => void,
) {
  const stream = new PassThrough();
  const originalRaw = source.isRaw;
  let pending: Buffer = Buffer.alloc(0);
  let inPaste = false;
  let timer: NodeJS.Timeout | undefined;
  let raw = false;

  function move(button: number, x: number, y: number, release: boolean) {
    const code = button & ~28;
    if (!release && (code === 64 || code === 65)) wheel(code === 64 ? 1 : -1);
    else if (x > 0 && y > 0) {
      if (release && (code === 0 || code === 3)) pointer?.({ kind: "release", x: x - 1, y: y - 1 });
      else if (!release && (code === 0 || code === 32)) pointer?.({
        kind: code === 0 ? "press" : "drag", x: x - 1, y: y - 1,
        ...(code === 0 && (button & 4) ? { extend: true } : {}),
      });
    }
  }

  function feed(chunk: Buffer | string) {
    clearTimeout(timer);
    const bytes = Buffer.concat([pending, Buffer.from(chunk)]);
    pending = Buffer.alloc(0);
    let at = 0;
    let unforwarded = 0;
    while (at < bytes.length) {
      const next = bytes.indexOf(escape, at);
      if (next < 0) { at = bytes.length; break; }
      at = next;
      const rest = bytes.subarray(at);
      const paste = inPaste ? pasteEnd : pasteStart;
      if (starts(rest, paste)) { inPaste = !inPaste; at += paste.length; continue; }
      const prefixes = inPaste ? [paste] : [paste, sgr, x10, oscBackground];
      if (prefixes.some((prefix) => prefix.length > rest.length && starts(prefix, rest))) break;
      if (inPaste) { at++; continue; }

      let length = 0;
      let button: number | undefined;
      let x = 0, y = 0;
      let release = false;
      if (starts(rest, x10)) {
        if (rest.length < 6) break;
        length = 6;
        button = rest[3]! - 32;
        x = rest[4]! - 32;
        y = rest[5]! - 32;
        release = (button & 3) === 3;
      } else if (starts(rest, sgr)) {
        const head = rest.subarray(3, 40).toString("latin1");
        const packet = /^([0-9]{1,3});([0-9]{1,9});([0-9]{1,9})([Mm])/.exec(head);
        if (!packet && rest.length < 40 && /^[0-9;]*$/.test(head)) break;
        if (packet) {
          length = packet[0].length + 3;
          button = Number(packet[1]);
          x = Number(packet[2]);
          y = Number(packet[3]);
          release = packet[4] === "m";
        }
      } else if (starts(rest, oscBackground)) {
        const head = rest.subarray(5, 45).toString("latin1");
        const packet = /^(rgb:[0-9a-f]{1,4}\/[0-9a-f]{1,4}\/[0-9a-f]{1,4})(?:\x07|\x1b\\)/i.exec(head);
        if (!packet && rest.length < 45 && /^[rgb:0-9a-f/]*\x1b?$/i.test(head)) break;
        if (packet) {
          length = packet[0].length + 5;
          background?.(packet[1]!);
        }
      }
      if (!length) { at++; continue; }
      stream.write(bytes.subarray(unforwarded, at));
      at += length;
      unforwarded = at;
      if (button !== undefined) move(button, x, y, release);
    }
    stream.write(bytes.subarray(unforwarded, at));
    pending = Buffer.from(bytes.subarray(at));
    if (pending.length && !inPaste) {
      timer = setTimeout(() => {
        stream.write(pending);
        pending = Buffer.alloc(0);
      }, 20);
    }
  }

  // Ink accepts a TTY-shaped readable. The underlying TTY still owns raw mode.
  const input = Object.assign(stream, {
    isTTY: true,
    setRawMode(enabled: boolean) {
      if (enabled !== raw) {
        raw = enabled;
        source.setRawMode(enabled || originalRaw);
        if (enabled) source.on("data", feed);
        else {
          source.off("data", feed);
          source.pause();
          clearTimeout(timer);
          pending = Buffer.alloc(0);
          inPaste = false;
        }
      }
      return input;
    },
    ref() { source.ref(); },
    unref() { source.unref(); },
  });

  return { input: input as unknown as ReadStream, close() { input.setRawMode(false); stream.destroy(); } };
}
