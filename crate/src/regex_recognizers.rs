use regex::Regex;
use std::sync::LazyLock;

use crate::checksum;
use crate::types::{DetectionSource, EntityType, PiiSpan, PipelineConfig};

/// A compiled regex recognizer for a specific PII type.
struct Recognizer {
    pattern: &'static LazyLock<Regex>,
    entity_type: EntityType,
    base_score: f64,
}

// --- Compiled regex patterns (compiled once, reused across calls) ---

static EMAIL_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"\b[A-Za-z0-9._%+\-]+@[A-Za-z0-9.\-]+\.[A-Za-z]{2,}\b").unwrap());

static PHONE_RE: LazyLock<Regex> = LazyLock::new(|| {
    // Phones need structural cues so bare digit runs (years, IDs) don't match.
    Regex::new(concat!(
        r"(?:",
        // International with leading +: +49 30 12345678, +1-212-555-1234, +442012345678
        r"\+\d{1,3}[\s\-.]?\(?\d{1,4}\)?[\s\-.]?\d{1,4}[\s\-.]?\d{1,9}",
        // Parenthesized area code: (212) 555-1234, (030) 1234567
        r"|\(\d{2,5}\)[\s\-.]?\d{2,4}[\s\-.]?\d{2,9}",
        // Three groups separated by space/dash/dot: 212-555-1234
        r"|\b\d{2,4}[\s\-.]\d{2,4}[\s\-.]\d{2,9}\b",
        // Two groups, second one long: 030 12345678
        r"|\b\d{2,5}[\s\-.]\d{6,12}\b",
        r")"
    ))
    .unwrap()
});

static SSN_RE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"\b\d{3}-\d{2}-\d{4}\b").unwrap());

static CREDIT_CARD_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"\b(?:\d{4}[\s\-]?){3}\d{4}\b").unwrap());

static IP_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"\b(?:(?:25[0-5]|2[0-4]\d|[01]?\d\d?)\.){3}(?:25[0-5]|2[0-4]\d|[01]?\d\d?)\b")
        .unwrap()
});

static IBAN_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"\b[A-Z]{2}\d{2}[\s]?[\dA-Z]{4}[\s]?(?:[\dA-Z]{4}[\s]?){1,7}[\dA-Z]{1,4}\b")
        .unwrap()
});

static DATE_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(concat!(
        r"(?:",
        // DD/MM/YYYY or MM/DD/YYYY or YYYY-MM-DD
        r"\b\d{1,2}[/\-.]\d{1,2}[/\-.]\d{2,4}\b",
        r"|\b\d{4}[/\-.]\d{1,2}[/\-.]\d{1,2}\b",
        // Month DD, YYYY
        r"|\b(?:Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|Jun(?:e)?|Jul(?:y)?|Aug(?:ust)?|Sep(?:tember)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?)\s+\d{1,2},?\s+\d{4}\b",
        r")"
    ))
    .unwrap()
});

const RECOGNIZERS: &[Recognizer] = &[
    Recognizer {
        pattern: &EMAIL_RE,
        entity_type: EntityType::Email,
        base_score: 0.95,
    },
    Recognizer {
        pattern: &PHONE_RE,
        entity_type: EntityType::Phone,
        base_score: 0.70,
    },
    Recognizer {
        pattern: &SSN_RE,
        entity_type: EntityType::Ssn,
        base_score: 0.80,
    },
    Recognizer {
        pattern: &CREDIT_CARD_RE,
        entity_type: EntityType::CreditCard,
        base_score: 0.75,
    },
    Recognizer {
        pattern: &IP_RE,
        entity_type: EntityType::IpAddress,
        base_score: 0.85,
    },
    Recognizer {
        pattern: &IBAN_RE,
        entity_type: EntityType::Iban,
        base_score: 0.80,
    },
    Recognizer {
        pattern: &DATE_RE,
        entity_type: EntityType::Date,
        base_score: 0.60,
    },
];

/// One more digit group after a phone match. No tabs or line breaks: those
/// separate table cells and list entries, not parts of a number.
static NEXT_DIGIT_GROUP_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^[ \u{A0}\u{202F}\-./]?\d+\b").unwrap());

/// One more digit group before a phone match, with the same separators.
static PREVIOUS_DIGIT_GROUP_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?:\+|\b)\d+[ \u{A0}\u{202F}\-./]$").unwrap());

/// Any recognizer pattern, anchored to the start of the text.
static DETECTION_START_RE: LazyLock<Regex> = LazyLock::new(|| {
    let patterns: Vec<_> = RECOGNIZERS.iter().map(|r| r.pattern.as_str()).collect();
    Regex::new(&format!("^(?:{})", patterns.join("|"))).unwrap()
});

/// The first bytes of `text`, enough to recognize a detection that starts there.
/// Without the limit, long digit runs would be scanned again for every group.
fn lookahead(text: &str) -> &str {
    let mut len = text.len().min(64);
    while !text.is_char_boundary(len) {
        len -= 1;
    }
    &text[..len]
}

/// Extend a phone match that ends at `end` over the digit groups that follow.
/// `text` must end where the next complete detection starts.
///
/// PHONE_RE allows a fixed number of groups, so on longer numbers it stops
/// early and would leave the last digits readable. Dropping such a match would
/// expose the whole number instead. The extension stops where another
/// detection starts, so two numbers in a row stay two numbers. A dot joins more
/// tightly than that: `06.12.34.56.78` is one number, not a date and a rest.
fn extend_over_digit_groups(text: &str, mut end: usize) -> usize {
    while let Some(group) = NEXT_DIGIT_GROUP_RE.find(&text[end..]) {
        let digits = group
            .as_str()
            .trim_start_matches(|c: char| !c.is_ascii_digit());
        let can_stop = digits.len() < group.len() && !group.as_str().starts_with('.');
        let rest = &text[end + group.len() - digits.len()..];
        if can_stop && DETECTION_START_RE.is_match(lookahead(rest)) {
            break;
        }
        end += group.len();
    }
    end
}

/// Extend a phone match that begins at `start` over the digit groups before it,
/// but not beyond `limit`, where the previous detection ends.
fn extend_back_over_digit_groups(text: &str, limit: usize, mut start: usize) -> usize {
    loop {
        let mut from = limit.max(start.saturating_sub(32));
        while !text.is_char_boundary(from) {
            from += 1;
        }
        match PREVIOUS_DIGIT_GROUP_RE.find(&text[from..start]) {
            // A match at a cut-off point may be the tail of a longer word.
            Some(group) if group.start() > 0 || from == limit => start = from + group.start(),
            _ => return start,
        }
    }
}

/// Whether the text goes on with one of `separators` and a digit.
fn continues_with_digits(text: &str, separators: &[u8]) -> bool {
    matches!(text.as_bytes(), [sep, digit, ..] if separators.contains(sep) && digit.is_ascii_digit())
}

fn is_full_match(pattern: &Regex, text: &str) -> bool {
    pattern
        .find(text)
        .is_some_and(|mat| mat.start() == 0 && mat.end() == text.len())
}

/// Whether `text` contains a phone pattern match.
pub fn contains_phone_number(text: &str) -> bool {
    PHONE_RE.is_match(text)
}

/// Run all regex recognizers against the input text.
/// Returns candidate PII spans with their type and base confidence score.
///
/// Disabled entity types are left out from the start, because the other types
/// decide where a phone number may begin and end.
pub fn detect_regex(text: &str, config: &PipelineConfig) -> Vec<PiiSpan> {
    let mut spans = Vec::new();
    let mut phone_score = None;

    for recognizer in RECOGNIZERS {
        if !config.is_entity_type_enabled(recognizer.entity_type) {
            continue;
        }
        if recognizer.entity_type == EntityType::Phone {
            phone_score = Some(recognizer.base_score);
            continue;
        }
        for mat in recognizer.pattern.find_iter(text) {
            spans.push(PiiSpan::new(
                mat.start(),
                mat.end(),
                recognizer.entity_type,
                recognizer.base_score,
                mat.as_str().to_string(),
                DetectionSource::Regex,
            ));
        }
    }

    let Some(phone_score) = phone_score else {
        return spans;
    };
    spans.sort_by_key(|span| span.start);

    let phones: Vec<_> = detect_phone_ranges(text, &spans)
        .into_iter()
        .map(|(start, end)| {
            PiiSpan::new(
                start,
                end,
                EntityType::Phone,
                phone_score,
                text[start..end].to_string(),
                DetectionSource::Regex,
            )
        })
        .collect();

    spans.retain(|span| !is_piece_of_dotted_phone(text, span, &phones));
    spans.extend(phones);
    spans
}

/// Find phone numbers as byte ranges. `others` are the matches of all other
/// recognizers, sorted by start.
fn detect_phone_ranges(text: &str, others: &[PiiSpan]) -> Vec<(usize, usize)> {
    let complete_starts: Vec<_> = others
        .iter()
        .filter(|other| is_complete_detection(text, other))
        .map(|other| other.start)
        // After a dot it is the tail of a dotted number, not a new detection.
        .filter(|&start| !text[..start].ends_with('.'))
        .collect();
    let mut phones = Vec::new();
    let mut from = 0;
    let mut next_other = 0;
    let mut others_end = 0;
    let mut blocked_until = 0;

    while let Some(mat) = PHONE_RE.find_at(text, from) {
        while let Some(other) = others.get(next_other).filter(|o| o.start <= mat.start()) {
            others_end = others_end.max(other.end);
            // One that overlaps an earlier detection may lose to it in the merge.
            if other.start >= from.max(blocked_until) && is_complete_detection(text, other) {
                blocked_until = other.end;
            }
            next_other += 1;
        }

        // The year of a date or the middle of an IBAN does not start a phone
        // number.
        if mat.start() < blocked_until {
            from = blocked_until;
            continue;
        }

        if is_full_match(&DATE_RE, mat.as_str()) && !is_dotted_pairs(text, mat.start(), mat.end()) {
            from = mat.end();
            continue;
        }

        let next_complete = complete_starts.partition_point(|&start| start < mat.end());
        let limit = complete_starts.get(next_complete).copied();
        let end = extend_over_digit_groups(&text[..limit.unwrap_or(text.len())], mat.end());
        let overlaps_other =
            others_end > mat.start() || others.get(next_other).is_some_and(|o| o.start < mat.end());
        let start = if overlaps_other {
            mat.start()
        } else {
            extend_back_over_digit_groups(text, others_end.max(from), mat.start())
        };
        phones.push((start, end));
        from = end;
    }

    phones
}

/// Whether `span` holds up on its own, so that no phone number can start in it.
fn is_complete_detection(text: &str, span: &PiiSpan) -> bool {
    let rest = &text[span.end..];
    match span.entity_type {
        EntityType::Date => !continues_with_digits(rest, b".-/"),
        EntityType::IpAddress => !continues_with_digits(rest, b"."),
        _ => checksum::validate(span),
    }
}

/// Whether the date-like `text[start..end]` is the start of a number written in
/// dotted pairs, such as `06.12.34.56.78`. A four-digit year makes it a date.
fn is_dotted_pairs(text: &str, start: usize, end: usize) -> bool {
    let groups = text[start..end].split('.');
    groups.clone().count() == 3
        && groups.clone().all(|group| group.len() == 2)
        && continues_with_digits(&text[end..], b".")
}

/// `06.12.34.56.78` is a phone number, but its first groups look like an IP
/// address or a date. Keeping those would leave the last groups readable.
fn is_piece_of_dotted_phone(text: &str, span: &PiiSpan, phones: &[PiiSpan]) -> bool {
    matches!(span.entity_type, EntityType::IpAddress | EntityType::Date)
        && continues_with_digits(&text[span.end..], b".")
        && phones
            .get(phones.partition_point(|phone| phone.end <= span.start))
            .is_some_and(|phone| phone.start <= span.start && span.end < phone.end)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn detect_regex(text: &str) -> Vec<PiiSpan> {
        super::detect_regex(text, &PipelineConfig::default())
    }

    #[test]
    fn test_email_detection() {
        let spans = detect_regex("Contact me at john.doe@example.com please");
        assert_eq!(spans.len(), 1);
        assert_eq!(spans[0].entity_type, EntityType::Email);
        assert_eq!(spans[0].text, "john.doe@example.com");
    }

    #[test]
    fn test_multiple_emails() {
        let spans = detect_regex("Send to a@b.com and c@d.org");
        let emails: Vec<_> = spans
            .iter()
            .filter(|s| s.entity_type == EntityType::Email)
            .collect();
        assert_eq!(emails.len(), 2);
    }

    #[test]
    fn test_phone_us_format() {
        let spans = detect_regex("Call 212-555-1234");
        let phones: Vec<_> = spans
            .iter()
            .filter(|s| s.entity_type == EntityType::Phone)
            .collect();
        assert!(phones.len() >= 1);
        assert!(phones[0].text.contains("212"));
    }

    #[test]
    fn test_phone_international() {
        let spans = detect_regex("Call +49 30 12345678");
        let phones: Vec<_> = spans
            .iter()
            .filter(|s| s.entity_type == EntityType::Phone)
            .collect();
        assert!(phones.len() >= 1);
    }

    #[test]
    fn test_german_numeric_date_is_not_phone() {
        let spans = detect_regex("Geburtsdatum 15.01.1990");
        let phones: Vec<_> = spans
            .iter()
            .filter(|s| s.entity_type == EntityType::Phone)
            .collect();
        let dates: Vec<_> = spans
            .iter()
            .filter(|s| s.entity_type == EntityType::Date)
            .collect();

        assert!(phones.is_empty());
        assert_eq!(dates.len(), 1);
        assert_eq!(dates[0].text, "15.01.1990");
    }

    #[test]
    fn test_year_numbers_are_not_phones() {
        let texts = [
            "Born in 1990",
            "Released in 2023",
            "between 2020 and 2024",
            "page 12345",
            "order 1234567",
        ];
        for text in texts {
            let phones: Vec<_> = detect_regex(text)
                .into_iter()
                .filter(|s| s.entity_type == EntityType::Phone)
                .collect();
            assert!(phones.is_empty(), "expected no phones in {text:?}, got {phones:?}");
        }
    }

    #[test]
    fn test_ssn() {
        let spans = detect_regex("SSN: 123-45-6789");
        let ssns: Vec<_> = spans
            .iter()
            .filter(|s| s.entity_type == EntityType::Ssn)
            .collect();
        assert_eq!(ssns.len(), 1);
        assert_eq!(ssns[0].text, "123-45-6789");
    }

    #[test]
    fn test_credit_card() {
        let spans = detect_regex("Card: 4111-1111-1111-1111");
        let ccs: Vec<_> = spans
            .iter()
            .filter(|s| s.entity_type == EntityType::CreditCard)
            .collect();
        assert_eq!(ccs.len(), 1);
    }

    #[test]
    fn test_credit_card_spaces() {
        let spans = detect_regex("Card: 4111 1111 1111 1111");
        let ccs: Vec<_> = spans
            .iter()
            .filter(|s| s.entity_type == EntityType::CreditCard)
            .collect();
        assert_eq!(ccs.len(), 1);
    }

    #[test]
    fn test_ip_address() {
        let spans = detect_regex("Server at 192.168.1.1 is down");
        let ips: Vec<_> = spans
            .iter()
            .filter(|s| s.entity_type == EntityType::IpAddress)
            .collect();
        assert_eq!(ips.len(), 1);
        assert_eq!(ips[0].text, "192.168.1.1");
    }

    #[test]
    fn test_ip_address_invalid_octets() {
        // 999.999.999.999 should not match the IP pattern
        let spans = detect_regex("Address 999.999.999.999");
        let ips: Vec<_> = spans
            .iter()
            .filter(|s| s.entity_type == EntityType::IpAddress)
            .collect();
        assert_eq!(ips.len(), 0);
    }

    #[test]
    fn test_iban() {
        let spans = detect_regex("IBAN: DE89370400440532013000");
        let ibans: Vec<_> = spans
            .iter()
            .filter(|s| s.entity_type == EntityType::Iban)
            .collect();
        assert_eq!(ibans.len(), 1);
    }

    #[test]
    fn test_date_iso() {
        let spans = detect_regex("Born on 1990-01-15");
        let dates: Vec<_> = spans
            .iter()
            .filter(|s| s.entity_type == EntityType::Date)
            .collect();
        assert!(dates.len() >= 1);
    }

    #[test]
    fn test_date_written() {
        let spans = detect_regex("Born on January 15, 2024");
        let dates: Vec<_> = spans
            .iter()
            .filter(|s| s.entity_type == EntityType::Date)
            .collect();
        assert!(dates.len() >= 1);
    }

    #[test]
    fn test_no_pii() {
        let spans = detect_regex("What is the weather today?");
        assert!(spans.is_empty());
    }

    #[test]
    fn test_empty_input() {
        let spans = detect_regex("");
        assert!(spans.is_empty());
    }

    #[test]
    fn test_mixed_pii() {
        let text = "Hi, my name is David and my email is david@corp.com. Call me at 212-555-1234.";
        let spans = detect_regex(text);
        let types: Vec<_> = spans.iter().map(|s| s.entity_type).collect();
        assert!(types.contains(&EntityType::Email));
        assert!(types.contains(&EntityType::Phone));
    }

    #[test]
    fn test_partial_email_no_match() {
        let spans = detect_regex("not-an-email@");
        let emails: Vec<_> = spans
            .iter()
            .filter(|s| s.entity_type == EntityType::Email)
            .collect();
        assert_eq!(emails.len(), 0);
    }

    /// Asserts no span starts or ends inside a word, i.e. directly next to a
    /// (possibly non-ASCII) alphanumeric character.
    fn assert_no_mid_word_spans(text: &str) {
        for span in detect_regex(text) {
            let before = text[..span.start].chars().next_back();
            let after = text[span.end..].chars().next();
            assert!(
                !before.is_some_and(char::is_alphanumeric),
                "span {span:?} starts mid-word in {text:?}"
            );
            assert!(
                !after.is_some_and(char::is_alphanumeric),
                "span {span:?} ends mid-word in {text:?}"
            );
        }
    }

    // `\b` must stay Unicode-aware (regex `unicode-perl` feature): with an
    // ASCII-only `\b`, `ü` counts as a non-word char and "ller@example.com"
    // would match as a partial email.
    #[test]
    fn test_unicode_word_boundary_no_partial_email() {
        let text = "müller@example.com";
        let emails: Vec<_> = detect_regex(text)
            .into_iter()
            .filter(|s| s.entity_type == EntityType::Email)
            .collect();
        assert!(
            emails.iter().all(|s| s.text == text),
            "expected the whole email or none, got {emails:?}"
        );
        assert!(!emails.iter().any(|s| s.text == "ller@example.com"));
        assert_no_mid_word_spans(text);
    }

    #[test]
    fn test_unicode_word_boundary_no_mid_word_matches() {
        for text in ["Bürö15.01.1990", "Straß192.168.1.1"] {
            assert_no_mid_word_spans(text);
        }
    }

    #[test]
    fn test_unicode_word_boundary_german_sentence() {
        let text = "Grüße, mein Name ist David, E-Mail müller@example.de, Tel +49 30 12345678";
        let spans = detect_regex(text);

        let emails: Vec<_> = spans
            .iter()
            .filter(|s| s.entity_type == EntityType::Email)
            .collect();
        assert!(
            emails.iter().all(|s| s.text == "müller@example.de"),
            "expected the whole email or none, got {emails:?}"
        );

        let phones: Vec<_> = spans
            .iter()
            .filter(|s| s.entity_type == EntityType::Phone)
            .collect();
        assert_eq!(phones.len(), 1, "got {phones:?}");
        assert_eq!(phones[0].text, "+49 30 12345678");

        assert_no_mid_word_spans(text);
    }

    fn phone_texts(text: &str) -> Vec<String> {
        detect_regex(text)
            .into_iter()
            .filter(|s| s.entity_type == EntityType::Phone)
            .map(|s| s.text)
            .collect()
    }

    // Issue 75: a match that stops between two digit groups leaves the rest of
    // the number readable next to the placeholder.
    #[test]
    fn test_phone_match_never_stops_inside_a_run_of_digit_groups() {
        for (text, number) in [
            (
                "Meine Steuer-ID lautet 67 370 597 990, bitte",
                "67 370 597 990",
            ),
            (
                "unter +49 (0)40 980 1293 oder per E-Mail",
                "+49 (0)40 980 1293",
            ),
            ("Rückruf an 0151 22 44 66 81, am besten", "0151 22 44 66 81"),
            (
                "Steueridentifikationsnummer: 12 345 678 901",
                "12 345 678 901",
            ),
            ("Tel. +49 30 1234 5678901234.", "+49 30 1234 5678901234"),
            ("Tel. (030) 1234 5678 90.", "(030) 1234 5678 90"),
            ("Tel. 030 123456-78.", "030 123456-78"),
            (
                "Tel. 0151\u{a0}22\u{a0}44\u{a0}66\u{a0}81.",
                "0151\u{a0}22\u{a0}44\u{a0}66\u{a0}81",
            ),
        ] {
            assert_eq!(phone_texts(text), [number], "in {text:?}");
        }
    }

    #[test]
    fn test_phone_extension_stops_before_the_next_detection() {
        assert_eq!(
            phone_texts("212-555-1234 212-555-5678"),
            ["212-555-1234", "212-555-5678"]
        );
        assert_eq!(phone_texts("030 1234567 15.01.1990"), ["030 1234567"]);
        assert_eq!(phone_texts("212-555-1234 10.0.0.5"), ["212-555-1234"]);
        assert!(phone_texts("15.01.1990 12345").is_empty());
        assert!(phone_texts("1990-01-15 10:30").is_empty());
    }

    #[test]
    fn test_phone_extension_stays_on_the_line_and_out_of_words() {
        for text in [
            "212-555-1234\n42 people",
            "212-555-1234\t42",
            "212-555-1234, 42",
            "212-555-1234. 42 people",
            "212-555-1234 3rd floor",
        ] {
            assert_eq!(phone_texts(text), ["212-555-1234"], "in {text:?}");
        }
    }

    #[test]
    fn test_phone_match_includes_leading_digit_groups() {
        for number in [
            "1 212 555 1234",
            "1-212-555-1234",
            "0151/22 44 66 81",
            "+49/151 22 44 66",
            "1 234 567 890 123 45",
            "030 123456/78",
            "06.12.34.56.78",
            "06.12.34.56.78.90",
        ] {
            assert_eq!(phone_texts(&format!("Tel. {number}, bitte")), [number]);
        }
    }

    #[test]
    fn test_phone_does_not_extend_back_into_other_text() {
        for text in [
            "1.2.1990 212-555-1234",
            "15.01.1990 212-555-1234",
            "10.0.0.5 212-555-1234",
            "A12 212-555-1234",
            "7\n212-555-1234",
            "7\t212-555-1234",
            "1. 212-555-1234",
        ] {
            assert_eq!(phone_texts(text), ["212-555-1234"], "in {text:?}");
        }
    }

    #[test]
    fn test_dates_next_to_digits_stay_dates() {
        for (text, dates) in [
            ("15.01.1990-20.01.1990", vec!["15.01.1990", "20.01.1990"]),
            ("15.01.1990/2", vec!["15.01.1990"]),
            ("1990-01-15 12345", vec!["1990-01-15"]),
            ("Am 15.01.1990.", vec!["15.01.1990"]),
        ] {
            let spans = detect_regex(text);
            let found: Vec<_> = spans
                .iter()
                .filter(|s| s.entity_type == EntityType::Date)
                .map(|s| s.text.as_str())
                .collect();
            assert_eq!(found, dates, "in {text:?}");
            assert!(phone_texts(text).is_empty(), "in {text:?}");
        }
    }
}
