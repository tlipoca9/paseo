use crate::errors::{EngineError, EngineErrorCode};
use std::collections::HashMap;
use std::path::Path;
use std::sync::OnceLock;
use syntect::parsing::{ParseState, Scope, ScopeStack, SyntaxReference, SyntaxSet};

pub const ROLE_PLAIN: u32 = 0;
pub const ROLE_KEYWORD: u32 = 1;
pub const ROLE_COMMENT: u32 = 2;
pub const ROLE_STRING: u32 = 3;
pub const ROLE_NUMBER: u32 = 4;
pub const ROLE_LITERAL: u32 = 5;
pub const ROLE_FUNCTION: u32 = 6;
pub const ROLE_DEFINITION: u32 = 7;
pub const ROLE_CLASS: u32 = 8;
pub const ROLE_TYPE: u32 = 9;
pub const ROLE_TAG: u32 = 10;
pub const ROLE_ATTRIBUTE: u32 = 11;
pub const ROLE_PROPERTY: u32 = 12;
pub const ROLE_VARIABLE: u32 = 13;
pub const ROLE_OPERATOR: u32 = 14;
pub const ROLE_PUNCTUATION: u32 = 15;
pub const ROLE_REGEXP: u32 = 16;
pub const ROLE_ESCAPE: u32 = 17;
pub const ROLE_META: u32 = 18;
pub const ROLE_HEADING: u32 = 19;
pub const ROLE_LINK: u32 = 20;
pub const ROLE_DIFF_ADDITION: u32 = 21;
pub const ROLE_DIFF_DELETION: u32 = 22;

static SYNTAX_SET: OnceLock<SyntaxSet> = OnceLock::new();

fn syntax_set() -> &'static SyntaxSet {
    SYNTAX_SET.get_or_init(two_face::syntax::extra_newlines)
}

#[derive(Debug, Clone)]
pub struct HighlightFileOutput {
    pub language: Option<String>,
    pub spans: Vec<u32>,
}

#[derive(Debug, Clone)]
pub struct HighlightDiffLinesOutput {
    pub language: Option<String>,
    pub spans: Vec<u32>,
    pub line_span_offsets: Vec<u32>,
}

fn resolve_syntax<'a>(
    set: &'a SyntaxSet,
    file_path: &str,
    language_override: Option<&str>,
) -> Option<&'a SyntaxReference> {
    if let Some(lang) = language_override.map(str::trim).filter(|s| !s.is_empty()) {
        if let Some(syntax) = set
            .find_syntax_by_token(lang)
            .or_else(|| set.find_syntax_by_extension(lang))
            .or_else(|| set.find_syntax_by_name(lang))
        {
            return Some(syntax);
        }
    }

    let path = Path::new(file_path);
    if let Some(file_name) = path.file_name().and_then(|n| n.to_str()) {
        if let Some(syntax) = set.find_syntax_by_extension(file_name) {
            return Some(syntax);
        }
    }

    if let Some(ext) = path.extension().and_then(|e| e.to_str()) {
        let lower = ext.to_ascii_lowercase();
        let mapped = match lower.as_str() {
            "mts" | "cts" => "ts",
            "mjs" | "cjs" => "js",
            "mdx" => "md",
            other => other,
        };
        if let Some(syntax) = set
            .find_syntax_by_extension(mapped)
            .or_else(|| set.find_syntax_by_token(mapped))
        {
            return Some(syntax);
        }
    }

    None
}

fn utf16_len(s: &str) -> u32 {
    s.chars().map(|ch| ch.len_utf16() as u32).sum()
}

fn push_or_merge_span(spans: &mut Vec<u32>, start_utf16: u32, len_utf16: u32, role_id: u32) {
    if role_id == ROLE_PLAIN || len_utf16 == 0 {
        return;
    }
    let count = spans.len();
    if count >= 3 {
        let prev_start = spans[count - 3];
        let prev_len = spans[count - 2];
        let prev_role = spans[count - 1];
        if prev_role == role_id && prev_start.saturating_add(prev_len) == start_utf16 {
            spans[count - 2] = prev_len.saturating_add(len_utf16);
            return;
        }
    }
    spans.push(start_utf16);
    spans.push(len_utf16);
    spans.push(role_id);
}

fn highlight_single_line(
    visible_line: &str,
    base_utf16_offset: u32,
    parse_state: &mut ParseState,
    scope_stack: &mut ScopeStack,
    set: &SyntaxSet,
    out_spans: &mut Vec<u32>,
    emit: bool,
) -> Result<(), EngineError> {
    let mut line_with_nl = String::with_capacity(visible_line.len() + 1);
    line_with_nl.push_str(visible_line);
    line_with_nl.push('\n');

    let ops = parse_state
        .parse_line(&line_with_nl, set)
        .map_err(|err| EngineError::new(EngineErrorCode::HighlightError, err.to_string()))?;

    if !emit {
        for (_offset, op) in ops {
            let _ = scope_stack.apply(&op);
        }
        return Ok(());
    }

    let max_byte = visible_line.len();
    let mut prev_byte = 0usize;
    let mut utf16_cursor = 0u32;

    for (raw_byte_offset, op) in ops {
        let next_byte = clamp_to_char_boundary(visible_line, raw_byte_offset.min(max_byte));
        if next_byte > prev_byte {
            let seg = &visible_line[prev_byte..next_byte];
            let seg_utf16 = utf16_len(seg);
            let role_id = scope_stack_to_role_id(scope_stack);
            push_or_merge_span(
                out_spans,
                base_utf16_offset.saturating_add(utf16_cursor),
                seg_utf16,
                role_id,
            );
            utf16_cursor = utf16_cursor.saturating_add(seg_utf16);
            prev_byte = next_byte;
        }
        let _ = scope_stack.apply(&op);
    }

    if prev_byte < max_byte {
        let seg = &visible_line[prev_byte..max_byte];
        let seg_utf16 = utf16_len(seg);
        let role_id = scope_stack_to_role_id(scope_stack);
        push_or_merge_span(
            out_spans,
            base_utf16_offset.saturating_add(utf16_cursor),
            seg_utf16,
            role_id,
        );
    }

    Ok(())
}

fn clamp_to_char_boundary(text: &str, mut byte_idx: usize) -> usize {
    if byte_idx >= text.len() {
        return text.len();
    }
    while byte_idx > 0 && !text.is_char_boundary(byte_idx) {
        byte_idx -= 1;
    }
    byte_idx
}

pub fn highlight_file(
    content: &str,
    file_path: &str,
    language: Option<&str>,
) -> Result<HighlightFileOutput, EngineError> {
    let set = syntax_set();
    let Some(syntax) = resolve_syntax(set, file_path, language) else {
        return Ok(HighlightFileOutput {
            language: None,
            spans: Vec::new(),
        });
    };

    if syntax.name.eq_ignore_ascii_case("Plain Text") {
        return Ok(HighlightFileOutput {
            language: None,
            spans: Vec::new(),
        });
    }

    let mut parse_state = ParseState::new(syntax);
    let mut scope_stack = ScopeStack::new();
    let mut spans = Vec::new();
    let mut file_utf16_offset = 0u32;

    for raw_line in content.split_inclusive('\n') {
        let visible_line = raw_line.trim_end_matches(['\r', '\n']);
        highlight_single_line(
            visible_line,
            file_utf16_offset,
            &mut parse_state,
            &mut scope_stack,
            set,
            &mut spans,
            true,
        )?;
        file_utf16_offset = file_utf16_offset.saturating_add(utf16_len(raw_line));
    }

    Ok(HighlightFileOutput {
        language: Some(syntax.name.clone()),
        spans,
    })
}

pub fn highlight_diff_lines(
    file_path: &str,
    language: Option<&str>,
    lines: &[String],
    full_content: Option<&str>,
    line_numbers: Option<&[u32]>,
) -> Result<HighlightDiffLinesOutput, EngineError> {
    let set = syntax_set();
    let Some(syntax) = resolve_syntax(set, file_path, language) else {
        let count = line_numbers.map_or(lines.len(), |nums| nums.len());
        return Ok(HighlightDiffLinesOutput {
            language: None,
            spans: Vec::new(),
            line_span_offsets: vec![0; count + 1],
        });
    };

    if syntax.name.eq_ignore_ascii_case("Plain Text") {
        let count = line_numbers.map_or(lines.len(), |nums| nums.len());
        return Ok(HighlightDiffLinesOutput {
            language: None,
            spans: Vec::new(),
            line_span_offsets: vec![0; count + 1],
        });
    }

    let mut parse_state = ParseState::new(syntax);
    let mut scope_stack = ScopeStack::new();

    if let Some(full) = full_content {
        if let Some(requested_numbers) = line_numbers {
            return highlight_selected_lines_from_full_content(
                full,
                requested_numbers,
                syntax,
                set,
                &mut parse_state,
                &mut scope_stack,
            );
        }
        let full_lines: Vec<&str> = full
            .split_inclusive('\n')
            .map(|l| l.trim_end_matches(['\r', '\n']))
            .collect();
        let mut spans = Vec::new();
        let mut offsets = Vec::with_capacity(full_lines.len() + 1);
        offsets.push(0);
        for line in full_lines {
            highlight_single_line(
                line,
                0,
                &mut parse_state,
                &mut scope_stack,
                set,
                &mut spans,
                true,
            )?;
            offsets.push((spans.len() / 3) as u32);
        }
        return Ok(HighlightDiffLinesOutput {
            language: Some(syntax.name.clone()),
            spans,
            line_span_offsets: offsets,
        });
    }

    let mut spans = Vec::new();
    let mut offsets = Vec::with_capacity(lines.len() + 1);
    offsets.push(0);
    for line in lines {
        let visible_line = line.trim_end_matches(['\r', '\n']);
        highlight_single_line(
            visible_line,
            0,
            &mut parse_state,
            &mut scope_stack,
            set,
            &mut spans,
            true,
        )?;
        offsets.push((spans.len() / 3) as u32);
    }

    Ok(HighlightDiffLinesOutput {
        language: Some(syntax.name.clone()),
        spans,
        line_span_offsets: offsets,
    })
}

fn highlight_selected_lines_from_full_content(
    full_content: &str,
    requested_numbers: &[u32],
    syntax: &SyntaxReference,
    set: &SyntaxSet,
    parse_state: &mut ParseState,
    scope_stack: &mut ScopeStack,
) -> Result<HighlightDiffLinesOutput, EngineError> {
    if requested_numbers.is_empty() {
        return Ok(HighlightDiffLinesOutput {
            language: Some(syntax.name.clone()),
            spans: Vec::new(),
            line_span_offsets: vec![0],
        });
    }

    let max_line = requested_numbers.iter().copied().max().unwrap_or(0) as usize;
    let mut wanted_spans: HashMap<u32, Vec<u32>> = HashMap::new();
    for &num in requested_numbers {
        wanted_spans.entry(num).or_default();
    }

    for (idx, raw_line) in full_content.split_inclusive('\n').enumerate() {
        if idx > max_line {
            break;
        }
        let visible_line = raw_line.trim_end_matches(['\r', '\n']);
        let idx_u32 = idx as u32;
        if let Some(bucket) = wanted_spans.get_mut(&idx_u32) {
            highlight_single_line(
                visible_line,
                0,
                parse_state,
                scope_stack,
                set,
                bucket,
                true,
            )?;
        } else {
            let mut scratch = Vec::new();
            highlight_single_line(
                visible_line,
                0,
                parse_state,
                scope_stack,
                set,
                &mut scratch,
                false,
            )?;
        }
    }

    let mut spans = Vec::new();
    let mut offsets = Vec::with_capacity(requested_numbers.len() + 1);
    offsets.push(0);
    for &num in requested_numbers {
        if let Some(line_spans) = wanted_spans.get(&num) {
            spans.extend_from_slice(line_spans);
        }
        offsets.push((spans.len() / 3) as u32);
    }

    Ok(HighlightDiffLinesOutput {
        language: Some(syntax.name.clone()),
        spans,
        line_span_offsets: offsets,
    })
}

fn scope_stack_to_role_id(stack: &ScopeStack) -> u32 {
    let scopes = stack.as_slice();
    // Walk from innermost (most specific) scope outward so escapes inside strings,
    // comment delimiters, and specific entity names win over outer container scopes.
    for scope in scopes.iter().rev() {
        let role = classify_scope(*scope);
        if role != ROLE_PLAIN {
            return role;
        }
    }
    ROLE_PLAIN
}

fn classify_scope(scope: Scope) -> u32 {
    let name = scope.build_string();

    if name.starts_with("comment") || name.starts_with("punctuation.definition.comment") {
        return ROLE_COMMENT;
    }
    if name.starts_with("constant.character.escape") {
        return ROLE_ESCAPE;
    }
    if name.starts_with("string.regexp") {
        return ROLE_REGEXP;
    }
    if name.starts_with("string") || name.starts_with("punctuation.definition.string") {
        return ROLE_STRING;
    }
    if name.starts_with("constant.numeric") {
        return ROLE_NUMBER;
    }
    if name.starts_with("constant.language") {
        return ROLE_LITERAL;
    }
    if name.starts_with("markup.heading")
        || name.starts_with("entity.name.section")
        || name.starts_with("punctuation.definition.heading")
    {
        return ROLE_HEADING;
    }
    if name.starts_with("markup.underline.link") {
        return ROLE_LINK;
    }
    if name.starts_with("markup.inserted")
        || name.starts_with("punctuation.definition.inserted")
    {
        return ROLE_DIFF_ADDITION;
    }
    if name.starts_with("markup.deleted") || name.starts_with("punctuation.definition.deleted") {
        return ROLE_DIFF_DELETION;
    }
    if name.starts_with("keyword.operator") {
        return ROLE_OPERATOR;
    }
    if name.starts_with("keyword") || name.starts_with("storage.modifier") {
        return ROLE_KEYWORD;
    }
    if name.starts_with("storage.type.primitive") || name.starts_with("storage.type.builtin") {
        return ROLE_TYPE;
    }
    if name.starts_with("storage.type") {
        return ROLE_KEYWORD;
    }
    if name.starts_with("entity.name.function")
        || name.starts_with("support.function")
        || name.starts_with("variable.function")
    {
        return ROLE_FUNCTION;
    }
    if name.starts_with("entity.name.class")
        || name.starts_with("entity.name.struct")
        || name.starts_with("entity.name.enum")
        || name.starts_with("entity.name.interface")
        || name.starts_with("entity.name.trait")
        || name.starts_with("support.class")
    {
        return ROLE_CLASS;
    }
    if name.starts_with("entity.name.type") || name.starts_with("support.type.primitive") {
        return ROLE_TYPE;
    }
    if name.starts_with("support.type.property-name")
        || name.starts_with("variable.other.property")
        || name.starts_with("variable.other.member")
        || name.starts_with("meta.object-literal.key")
    {
        return ROLE_PROPERTY;
    }
    if name.starts_with("support.type") {
        return ROLE_TYPE;
    }
    if name.starts_with("entity.name.tag") {
        return ROLE_TAG;
    }
    if name.starts_with("entity.other.attribute-name") {
        return ROLE_ATTRIBUTE;
    }
    if name.starts_with("entity.name.label") || name.starts_with("variable.other.constant") {
        return ROLE_DEFINITION;
    }
    if name.starts_with("meta.preprocessor")
        || name.starts_with("meta.annotation")
        || name.starts_with("meta.decorator")
    {
        return ROLE_META;
    }
    if name.starts_with("variable") {
        return ROLE_VARIABLE;
    }
    if name.starts_with("punctuation") {
        return ROLE_PUNCTUATION;
    }

    ROLE_PLAIN
}

#[cfg(test)]
mod tests {
    use super::*;

    fn slice_utf16(text: &str, start: u32, len: u32) -> String {
        let units: Vec<u16> = text.encode_utf16().collect();
        String::from_utf16(&units[start as usize..(start + len) as usize]).unwrap()
    }

    #[test]
    fn highlights_typescript_with_cjk_and_emoji_utf16_offsets() {
        let source = "const s = \"你好 🚀 👨‍👩‍👧‍👦\"; // 注释 🎉\nconst n = 42;\n";
        let out = highlight_file(source, "sample.ts", None).unwrap();
        assert!(out.language.is_some());
        assert_eq!(out.spans.len() % 3, 0);

        let mut saw_comment = false;
        let mut saw_number = false;
        for chunk in out.spans.chunks_exact(3) {
            let sliced = slice_utf16(source, chunk[0], chunk[1]);
            if chunk[2] == ROLE_COMMENT && sliced == "// 注释 🎉" {
                saw_comment = true;
            }
            if chunk[2] == ROLE_NUMBER && sliced == "42" {
                saw_number = true;
            }
        }
        assert!(saw_comment, "expected exact UTF-16 comment span");
        assert!(saw_number, "expected exact UTF-16 number span after emoji line");
    }
}
