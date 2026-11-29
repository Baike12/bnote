/**
 * The exit reason: the only way out of a focus stretch is a written one.
 *
 * The rule exists so leaving early costs more than staying: at least twenty
 * characters, no run of the same character (a row of "啊" is not a reason),
 * and the settings page refuses paste and drop so the text has to be typed.
 * Whitespace is not counted - spacing is not an argument either.
 *
 * Pure: the modal and the store share this one verdict, so the button state
 * and the accepted text can never disagree.
 */

/** Minimum number of characters the reason has to hold. */
export const EXIT_REASON_MIN_CHARS = 20;

export interface ExitReasonVerdict {
  ok: boolean;
  /** Empty when `ok`; the user-facing reason otherwise. */
  message: string;
}

/** Characters that count: no whitespace, one code point per character. */
export function reasonChars(text: string): string[] {
  return [...text.replace(/\s/gu, "")];
}

export function checkExitReason(text: string): ExitReasonVerdict {
  const chars = reasonChars(text);
  if (chars.length < EXIT_REASON_MIN_CHARS) {
    return {
      ok: false,
      message: `理由至少 ${EXIT_REASON_MIN_CHARS} 个字,现在 ${chars.length} 个`,
    };
  }
  for (let i = 1; i < chars.length; i++) {
    if (chars[i] === chars[i - 1]) {
      return { ok: false, message: "理由里不能连续重复同一个字" };
    }
  }
  return { ok: true, message: "" };
}
