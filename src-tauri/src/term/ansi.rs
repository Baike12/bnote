/// Strips what a terminal prints for the cursor and the screen, keeping the
/// text: CSI sequences (`ESC [ … final`), OSC titles (`ESC ] … BEL/ST`) and
/// other two-character escapes. Lone `\r` (progress bars rewinding) is turned
/// into a newline; control bytes other than `\n` and `\t` are dropped. This is
/// a reading aid, not a full emulator: xterm still gets the raw bytes.
pub(super) fn clean_ansi(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    let mut chars = input.chars().peekable();
    while let Some(c) = chars.next() {
        match c {
            '\x1b' => match chars.next() {
                Some('[') => {
                    // CSI: parameter/intermediate bytes, then one final byte.
                    for c in chars.by_ref() {
                        if ('\x40'..='\x7e').contains(&c) {
                            break;
                        }
                    }
                }
                Some(']') => {
                    // OSC: ended by BEL or ST (ESC \).
                    while let Some(c) = chars.next() {
                        if c == '\x07' {
                            break;
                        }
                        if c == '\x1b' && chars.peek() == Some(&'\\') {
                            chars.next();
                            break;
                        }
                    }
                }
                Some(_) => {}
                None => break,
            },
            // CRLF is one line break; a lone CR only rewinds the cursor (a
            // progress bar), which reads as a line break in a log.
            '\r' => {
                if chars.peek() == Some(&'\n') {
                    chars.next();
                }
                out.push('\n');
            }
            '\n' => out.push('\n'),
            '\t' => out.push('\t'),
            c if c.is_control() => {}
            c => out.push(c),
        }
    }
    out
}
