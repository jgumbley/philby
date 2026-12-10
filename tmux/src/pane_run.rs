pub fn decode_base64url(input: &str) -> Result<String, String> {
    let mut bytes = Vec::with_capacity(input.len() * 3 / 4);
    let mut buf: u32 = 0;
    let mut bits: u8 = 0;
    for byte in input.bytes() {
        if byte == b'=' {
            break;
        }
        let val = match byte {
            b'A'..=b'Z' => byte - b'A',
            b'a'..=b'z' => byte - b'a' + 26,
            b'0'..=b'9' => byte - b'0' + 52,
            b'-' => 62,
            b'_' => 63,
            _ => return Err(format!("Invalid base64url byte: {byte}")),
        };
        buf = (buf << 6) | u32::from(val);
        bits += 6;
        if bits >= 8 {
            bits -= 8;
            bytes.push((buf >> bits) as u8);
            buf &= (1 << bits) - 1;
        }
    }
    String::from_utf8(bytes).map_err(|error| error.to_string())
}

pub fn editor_document(source: &str, target: &str) -> Option<String> {
    const PREFIX: &str = "edit-file-";
    if source == "shared" {
        target
            .strip_prefix(PREFIX)
            .and_then(|encoded| decode_base64url(encoded).ok())
    } else {
        None
    }
}

pub fn resume_editor(pane: &str) -> Vec<String> {
    vec![
        "if-shell".into(),
        "-F".into(),
        "-t".into(),
        pane.into(),
        "#{@philby_editor_idle}".into(),
        format!("set-option -pu -t {pane} @philby_editor_idle ; wait-for -S philby-editor-{pane}"),
    ]
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn decodes_editor_document_target() {
        assert_eq!(
            editor_document("shared", "edit-file-aGVsbG8ubWQ").as_deref(),
            Some("hello.md")
        );
        assert_eq!(editor_document("frame", "edit-file-aGVsbG8ubWQ"), None);
        assert_eq!(editor_document("shared", "lg-view"), None);
    }

    #[test]
    fn builds_resume_editor_command() {
        let args = resume_editor("%4");
        assert_eq!(args[0], "if-shell");
        assert_eq!(args[3], "%4");
        assert!(args[5].contains("philby-editor-%4"));
    }
}
