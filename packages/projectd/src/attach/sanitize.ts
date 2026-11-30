// The attach sanitizer (03 §5 channel rules, SEC-6): text that reaches the operator's terminal through `pp attach` has
// no byte that could drive the terminal. It removes C0 controls except LF and TAB (CR included: it overwrites a line),
// DEL, C1 (U+0080-U+009F), every ESC-introduced sequence (CSI, OSC, DCS, SOS/PM/APC strings, SS2/SS3, and the plain
// two-byte and `nF` forms), the 8-bit C1 introducers of the same sequences (U+009B CSI, U+009D OSC, ...), and the bidi
// overrides U+202A-U+202E and U+2066-U+2069. It runs in projectd, where the stream is made, so every consumer of the
// socket (pp, the pi extension, Rex over `ssh -L`) is clean without trusting its own filter.
//
// The stream arrives in arbitrary chunks (one model delta can end inside an escape sequence), so the sanitizer is a
// state machine; `Sanitizer.push` carries the state to the next chunk. A string sequence (OSC, DCS, ...) that never ends
// is cut off after `MAX_STRING` code points, so an unterminated `ESC ]` cannot swallow the rest of the stream; the
// remainder is then plain text and is cleaned as such.

type State =
  | "text"
  | "esc" // after ESC
  | "esc_inter" // ESC, then 0x20-0x2F intermediates, waiting for the final byte (nF)
  | "csi"
  | "str" // OSC, DCS, SOS, PM, APC: ends at BEL or ST
  | "str_esc" // ESC inside a string: `\` ends it
  | "ss"; // SS2/SS3: one more character belongs to the sequence

/** Longest string sequence (OSC, DCS, ...) swallowed before the sanitizer gives up on its terminator. */
export const MAX_STRING = 4096;
/** Longest CSI parameter run, for the same reason. */
const MAX_CSI = 256;

const isBidi = (c: number): boolean => (c >= 0x202a && c <= 0x202e) || (c >= 0x2066 && c <= 0x2069);

export class Sanitizer {
  private state: State = "text";
  private held = 0;

  /** The clean text of `chunk`; an unfinished escape sequence at its end is kept for the next call. */
  push(chunk: string): string {
    let out = "";
    for (const ch of chunk) {
      const c = ch.codePointAt(0) ?? 0;
      switch (this.state) {
        case "text":
          out += this.text(ch, c);
          break;
        case "esc":
          this.afterEsc(c);
          break;
        case "esc_inter":
          if (c >= 0x20 && c <= 0x2f) break;
          this.state = "text";
          // A final byte ends the sequence; anything else means it was not one, and the character is read as text.
          if (c < 0x30 || c > 0x7e) out += this.text(ch, c);
          break;
        case "csi":
          out += this.csi(ch, c);
          break;
        case "str":
          out += this.str(ch, c);
          break;
        case "str_esc":
          // ESC \ is ST. Any other character cancels the string and starts a new escape.
          if (c === 0x5c) this.state = "text";
          else {
            this.state = "text";
            if (c === 0x1b) this.state = "esc";
            else out += this.text(ch, c);
          }
          break;
        case "ss":
          this.state = "text";
          break;
      }
    }
    return out;
  }

  /** The stream ended: an unfinished sequence is dropped, never emitted. */
  reset(): void {
    this.state = "text";
    this.held = 0;
  }

  private text(ch: string, c: number): string {
    if (c === 0x1b) {
      this.state = "esc";
      return "";
    }
    if (c >= 0x80 && c <= 0x9f) {
      this.introduce(c);
      return "";
    }
    if (c < 0x20) return c === 0x0a || c === 0x09 ? ch : "";
    if (c === 0x7f || isBidi(c)) return "";
    return ch;
  }

  /** The 8-bit C1 introducers; every other C1 control is dropped on its own. */
  private introduce(c: number): void {
    if (c === 0x9b) this.begin("csi");
    else if (c === 0x9d || c === 0x90 || c === 0x98 || c === 0x9e || c === 0x9f) this.begin("str");
    else if (c === 0x8e || c === 0x8f) this.state = "ss";
  }

  private begin(s: "csi" | "str"): void {
    this.state = s;
    this.held = 0;
  }

  private afterEsc(c: number): void {
    if (c === 0x5b) this.begin("csi");
    else if (c === 0x5d || c === 0x50 || c === 0x58 || c === 0x5e || c === 0x5f) this.begin("str");
    else if (c === 0x4e || c === 0x4f) this.state = "ss";
    else if (c >= 0x20 && c <= 0x2f) this.state = "esc_inter";
    else if (c === 0x1b) this.state = "esc";
    else this.state = "text"; // ESC + one more character (Fe, Fp, Fs): both gone
  }

  private csi(ch: string, c: number): string {
    this.held++;
    if (c >= 0x40 && c <= 0x7e) this.state = "text";
    else if (c >= 0x20 && c <= 0x3f && this.held <= MAX_CSI) return "";
    else {
      // A byte that cannot be part of a CSI sequence, or a run too long to be one: the sequence is abandoned and
      // this character is read as text (an ESC starts the next sequence).
      this.state = "text";
      return this.text(ch, c);
    }
    return "";
  }

  private str(ch: string, c: number): string {
    this.held++;
    if (c === 0x07 || c === 0x9c) this.state = "text";
    else if (c === 0x1b) this.state = "str_esc";
    else if (this.held > MAX_STRING) {
      this.state = "text";
      return this.text(ch, c);
    }
    return "";
  }
}

/** One-shot form for a complete string. */
export function sanitize(text: string): string {
  return new Sanitizer().push(text);
}
