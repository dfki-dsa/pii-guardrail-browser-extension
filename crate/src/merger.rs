use crate::regex_recognizers;
use crate::types::{DetectionSource, EntityType, PiiSpan};

/// Merge overlapping PII spans, keeping authoritative structured detections
/// ahead of weaker overlapping guesses.
///
/// Algorithm:
/// 1. Sort spans by start position, then by score descending.
/// 2. Iterate through sorted spans, greedily keeping spans that don't overlap
///    with already-accepted spans.
/// 3. Resolve overlaps by source/type precedence first, then score.
pub fn merge_spans(mut spans: Vec<PiiSpan>) -> Vec<PiiSpan> {
    if spans.len() <= 1 {
        return spans;
    }

    // Sort by start position; on ties, prefer higher score
    spans.sort_by(|a, b| {
        a.start.cmp(&b.start).then(
            b.score
                .partial_cmp(&a.score)
                .unwrap_or(std::cmp::Ordering::Equal),
        )
    });

    let mut merged: Vec<PiiSpan> = Vec::with_capacity(spans.len());

    for span in spans {
        // Check if this span overlaps with the last accepted span
        if let Some(last) = merged.last() {
            if span.overlaps(last) {
                if should_replace(last, &span) {
                    let last_idx = merged.len() - 1;
                    merged[last_idx] = span;
                }
                continue;
            }
        }
        merged.push(span);
    }

    merged
}

/// Bring back NER spans that lost to a phone pattern match although dropping
/// them leaves part of the text uncovered.
///
/// The phone pattern only knows a few groupings, so it can match a piece of a
/// longer number. `merge_spans` then prefers that piece over an NER span that
/// has all of it, and the remaining digits stay readable. Other structured
/// types have a checksum or a fixed shape and keep their precedence.
///
/// `ner_spans` must only hold spans that pass the confidence threshold. A span
/// that is filtered out later would take the phone match with it.
pub fn restore_ner_around_phones(merged: &mut Vec<PiiSpan>, mut ner_spans: Vec<PiiSpan>) {
    ner_spans.sort_by(|a, b| {
        (b.end - b.start)
            .cmp(&(a.end - a.start))
            .then(b.score.total_cmp(&a.score))
    });

    for ner in ner_spans {
        // `merged` is sorted and free of overlaps, so the hits are contiguous.
        let from = merged.partition_point(|span| span.end <= ner.start);
        let to = merged.partition_point(|span| span.start < ner.end);
        let hits = &merged[from..to];
        if hits.is_empty() || !hits.iter().all(is_phone_match) {
            continue;
        }

        if hits
            .iter()
            .all(|p| ner.start <= p.start && p.end <= ner.end)
        {
            if has_digit_outside(&ner, hits) {
                merged.splice(from..to, [ner]);
            }
        } else if let [phone] = hits {
            // The match ran on into a neighbouring entity, e.g. a house number.
            // Cut it back if what is left still holds a phone number.
            if let Some(phone) = cut_phone_back(phone, &ner) {
                let pair = if phone.start < ner.start {
                    [phone, ner]
                } else {
                    [ner, phone]
                };
                merged.splice(from..to, pair);
            }
        }
    }
}

fn cut_phone_back(phone: &PiiSpan, ner: &PiiSpan) -> Option<PiiSpan> {
    let (start, text) = if phone.start < ner.start && phone.end < ner.end {
        let text = &phone.text[..ner.start - phone.start];
        let text = text.trim_end_matches(|c: char| !c.is_ascii_digit());
        (phone.start, text)
    } else if ner.start < phone.start && ner.end < phone.end {
        let text = &phone.text[ner.end - phone.start..];
        let text = text.trim_start_matches(|c: char| !c.is_ascii_digit() && c != '+' && c != '(');
        (phone.end - text.len(), text)
    } else {
        return None;
    };

    regex_recognizers::contains_phone_number(text).then(|| PiiSpan {
        start,
        end: start + text.len(),
        text: text.to_string(),
        ..phone.clone()
    })
}

fn is_phone_match(span: &PiiSpan) -> bool {
    span.source == DetectionSource::Regex && span.entity_type == EntityType::Phone
}

fn has_digit_outside(ner: &PiiSpan, phones: &[PiiSpan]) -> bool {
    ner.text.bytes().enumerate().any(|(i, byte)| {
        let pos = ner.start + i;
        byte.is_ascii_digit() && !phones.iter().any(|p| (p.start..p.end).contains(&pos))
    })
}

fn should_replace(existing: &PiiSpan, candidate: &PiiSpan) -> bool {
    let existing_precedence = precedence(existing);
    let candidate_precedence = precedence(candidate);

    if candidate_precedence != existing_precedence {
        return candidate_precedence > existing_precedence;
    }

    candidate.score > existing.score
}

fn precedence(span: &PiiSpan) -> u8 {
    match span.source {
        DetectionSource::Manual => 3,
        DetectionSource::Regex if is_authoritative_structured_type(span.entity_type) => 2,
        DetectionSource::Regex | DetectionSource::Ner => 1,
    }
}

fn is_authoritative_structured_type(entity_type: EntityType) -> bool {
    matches!(
        entity_type,
        EntityType::CreditCard
            | EntityType::Iban
            | EntityType::Ssn
            | EntityType::Email
            | EntityType::Phone
            | EntityType::IpAddress
            | EntityType::Date
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    fn span(start: usize, end: usize, score: f64, entity_type: EntityType) -> PiiSpan {
        PiiSpan::new(
            start,
            end,
            entity_type,
            score,
            format!("[{}-{}]", start, end),
            DetectionSource::Regex,
        )
    }

    fn sourced_span(
        start: usize,
        end: usize,
        score: f64,
        entity_type: EntityType,
        source: DetectionSource,
    ) -> PiiSpan {
        PiiSpan::new(
            start,
            end,
            entity_type,
            score,
            format!("[{}-{}]", start, end),
            source,
        )
    }

    #[test]
    fn test_no_overlap() {
        let spans = vec![
            span(0, 5, 0.9, EntityType::Person),
            span(10, 15, 0.8, EntityType::Email),
        ];
        let result = merge_spans(spans);
        assert_eq!(result.len(), 2);
    }

    #[test]
    fn test_full_overlap_keep_higher_score() {
        let spans = vec![
            span(0, 10, 0.9, EntityType::Person),
            span(0, 10, 0.7, EntityType::Organization),
        ];
        let result = merge_spans(spans);
        assert_eq!(result.len(), 1);
        assert_eq!(result[0].entity_type, EntityType::Person);
        assert!((result[0].score - 0.9).abs() < 0.01);
    }

    #[test]
    fn test_partial_overlap_keep_higher_score() {
        let spans = vec![
            span(0, 10, 0.7, EntityType::Person),
            span(5, 15, 0.9, EntityType::Organization),
        ];
        let result = merge_spans(spans);
        assert_eq!(result.len(), 1);
        // The higher-scoring span should win
        assert!((result[0].score - 0.9).abs() < 0.01);
    }

    #[test]
    fn test_adjacent_no_overlap() {
        let spans = vec![
            span(0, 5, 0.9, EntityType::Person),
            span(5, 10, 0.8, EntityType::Email),
        ];
        let result = merge_spans(spans);
        assert_eq!(result.len(), 2); // adjacent, not overlapping
    }

    #[test]
    fn test_empty() {
        let result = merge_spans(vec![]);
        assert!(result.is_empty());
    }

    #[test]
    fn test_single_span() {
        let spans = vec![span(0, 10, 0.9, EntityType::Person)];
        let result = merge_spans(spans);
        assert_eq!(result.len(), 1);
    }

    #[test]
    fn test_three_way_overlap() {
        let spans = vec![
            span(0, 10, 0.5, EntityType::Person),
            span(3, 12, 0.9, EntityType::Organization),
            span(8, 15, 0.7, EntityType::Location),
        ];
        let result = merge_spans(spans);
        // First span at 0-10 (0.5) overlaps with 3-12 (0.9) → keep 0.9 at 3-12
        // Then 3-12 overlaps with 8-15 → keep 0.9 at 3-12
        assert_eq!(result.len(), 1);
        assert!((result[0].score - 0.9).abs() < 0.01);
    }

    #[test]
    fn test_mixed_overlapping_and_not() {
        let spans = vec![
            span(0, 5, 0.9, EntityType::Person),
            span(3, 8, 0.7, EntityType::Organization),
            span(20, 30, 0.8, EntityType::Email),
            span(25, 35, 0.6, EntityType::Phone),
        ];
        let result = merge_spans(spans);
        assert_eq!(result.len(), 2);
        assert_eq!(result[0].entity_type, EntityType::Person);
        assert_eq!(result[1].entity_type, EntityType::Email);
    }

    #[test]
    fn structured_regex_beats_higher_scoring_overlapping_ner() {
        let spans = vec![
            sourced_span(0, 19, 0.99, EntityType::BankAccount, DetectionSource::Ner),
            sourced_span(3, 19, 0.75, EntityType::CreditCard, DetectionSource::Regex),
        ];

        let result = merge_spans(spans);

        assert_eq!(result.len(), 1);
        assert_eq!(result[0].entity_type, EntityType::CreditCard);
        assert_eq!(result[0].source, DetectionSource::Regex);
    }

    #[test]
    fn non_authoritative_conflicts_still_fall_back_to_score() {
        let spans = vec![
            sourced_span(0, 10, 0.70, EntityType::Person, DetectionSource::Regex),
            sourced_span(0, 10, 0.95, EntityType::Organization, DetectionSource::Ner),
        ];

        let result = merge_spans(spans);

        assert_eq!(result.len(), 1);
        assert_eq!(result[0].entity_type, EntityType::Organization);
        assert_eq!(result[0].source, DetectionSource::Ner);
    }

    fn found(
        text: &str,
        part: &str,
        score: f64,
        kind: EntityType,
        source: DetectionSource,
    ) -> PiiSpan {
        let start = text.find(part).unwrap();
        PiiSpan::new(
            start,
            start + part.len(),
            kind,
            score,
            part.to_string(),
            source,
        )
    }

    /// Merge one phone pattern match with one NER span, as the pipeline does.
    fn merge_phone_with_ner(phone: PiiSpan, ner: PiiSpan) -> Vec<PiiSpan> {
        let mut merged = merge_spans(vec![phone, ner.clone()]);
        restore_ner_around_phones(&mut merged, vec![ner]);
        merged
    }

    // Issue 75, with the cut phone matches written out so that the merge is
    // tested on its own. The scores cover both sort orders at equal starts.
    #[test]
    fn ner_span_with_the_whole_number_beats_a_cut_phone_match() {
        for (whole, cut, kind) in [
            ("67 370 597 990", "67 370 597", EntityType::Misc),
            ("+49 (0)40 980 1293", "+49 (0)40 980", EntityType::Phone),
            ("0151 22 44 66 81", "0151 22 44", EntityType::Phone),
            ("1 212 555 1234", "212 555 1234", EntityType::Phone),
        ] {
            for ner_score in [0.94, 0.80] {
                let result = merge_phone_with_ner(
                    found(whole, cut, 0.85, EntityType::Phone, DetectionSource::Regex),
                    found(whole, whole, ner_score, kind, DetectionSource::Ner),
                );
                assert_eq!(result.len(), 1, "got {result:?}");
                assert_eq!(result[0].text, whole);
                assert_eq!(result[0].source, DetectionSource::Ner);
            }
        }
    }

    #[test]
    fn other_structured_types_still_beat_a_longer_ner_span() {
        let text = "ref 77 15.01.1990";
        let date = found(
            text,
            "15.01.1990",
            0.6,
            EntityType::Date,
            DetectionSource::Regex,
        );
        let ner = found(
            text,
            "77 15.01.1990",
            0.99,
            EntityType::Misc,
            DetectionSource::Ner,
        );

        let result = merge_phone_with_ner(date, ner);

        assert_eq!(result.len(), 1);
        assert_eq!(result[0].entity_type, EntityType::Date);
    }
}
