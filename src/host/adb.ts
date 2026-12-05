export interface Device {
  serial: string;
  /** `device`, `offline`, `unauthorized`, … as adb reports it. */
  state: string;
  model: string;
  emulator: boolean;
  /** Android version and, for an emulator, its AVD name; read once per connection. */
  release?: string;
  avd?: string;
}

/** `adb track-devices -l` payload lines: `serial state key:value…`. */
export function parseDeviceLines(text: string): Device[] {
  return text
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean)
    .flatMap((line) => {
      const [serial, state, ...props] = line.split(/\s+/);
      if (!serial || !state) return [];
      const prop = (k: string) => props.find((p) => p.startsWith(`${k}:`))?.slice(k.length + 1);
      return [
        {
          serial,
          state,
          model: (prop("model") ?? prop("device") ?? serial).replace(/_/g, " "),
          emulator: serial.startsWith("emulator-"),
        },
      ];
    });
}
/** Splits adb's length-prefixed frames (4 hex digits, then the payload). */
export function readFrames(buffer: string): { frames: string[]; rest: string } {
  const frames: string[] = [];
  let at = 0;
  while (buffer.length - at >= 4) {
    const size = parseInt(buffer.slice(at, at + 4), 16);
    if (Number.isNaN(size) || buffer.length - at - 4 < size) break;
    frames.push(buffer.slice(at + 4, at + 4 + size));
    at += 4 + size;
  }
  return { frames, rest: buffer.slice(at) };
}

