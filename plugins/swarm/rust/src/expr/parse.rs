use serde_json::{Number, Value};

pub const MAX_EXPR_LEN: usize = 500;

const FUNCS: &[(&str, usize, usize)] = &[
    ("length", 1, 1),
    ("count", 1, 2),
    ("unique_by", 2, 2),
    ("filter", 2, 2),
    ("flatten", 1, 1),
    ("min", 1, 1),
    ("max", 1, 1),
    ("sum", 1, 1),
    ("contains", 2, 2),
];

fn func_list() -> String {
    FUNCS.iter().map(|(n, _, _)| *n).collect::<Vec<_>>().join(", ")
}

#[derive(Debug, Clone)]
pub enum Expr {
    Lit { v: Value, pos: usize },
    Id { name: String, pos: usize },
    Mem { obj: Box<Expr>, key: MemKey, pos: usize },
    Not { e: Box<Expr>, pos: usize },
    Neg { e: Box<Expr>, pos: usize },
    And { l: Box<Expr>, r: Box<Expr>, pos: usize },
    Or { l: Box<Expr>, r: Box<Expr>, pos: usize },
    Cmp { op: String, l: Box<Expr>, r: Box<Expr>, pos: usize },
    Call { name: String, args: Vec<Expr>, pos: usize },
}

#[derive(Debug, Clone)]
pub enum MemKey {
    Field(String),
    Computed(Box<Expr>),
}

impl Expr {
    pub fn pos(&self) -> usize {
        match self {
            Expr::Lit { pos, .. }
            | Expr::Id { pos, .. }
            | Expr::Mem { pos, .. }
            | Expr::Not { pos, .. }
            | Expr::Neg { pos, .. }
            | Expr::And { pos, .. }
            | Expr::Or { pos, .. }
            | Expr::Cmp { pos, .. }
            | Expr::Call { pos, .. } => *pos,
        }
    }
}

pub fn fail(msg: &str, src: Option<&str>, pos: Option<usize>) -> String {
    let mut m = msg.to_string();
    if let Some(s) = src {
        m.push_str("\n  ");
        m.push_str(&s.replace('\n', " "));
        if let Some(p) = pos {
            m.push_str("\n  ");
            for _ in 0..p {
                m.push(' ');
            }
            m.push('^');
        }
    }
    m
}

#[derive(Debug, Clone, PartialEq)]
enum TokKind {
    Num(f64),
    Str(String),
    Ident(String),
    Op(String),
    Eof,
}

#[derive(Debug, Clone)]
struct Tok {
    k: TokKind,
    pos: usize,
}

impl Tok {
    fn text(&self) -> String {
        match &self.k {
            TokKind::Num(n) => n.to_string(),
            TokKind::Str(s) | TokKind::Ident(s) | TokKind::Op(s) => s.clone(),
            TokKind::Eof => String::new(),
        }
    }

    fn is_op(&self, op: &str) -> bool {
        matches!(&self.k, TokKind::Op(s) if s == op)
    }
}

fn lex(src: &str) -> Result<Vec<Tok>, String> {
    let chars: Vec<char> = src.chars().collect();
    let mut toks = Vec::new();
    let mut i = 0;
    while i < chars.len() {
        let c = chars[i];
        if c.is_whitespace() {
            i += 1;
            continue;
        }
        if c.is_ascii_digit() {
            let start = i;
            i += 1;
            while i < chars.len() && chars[i].is_ascii_digit() {
                i += 1;
            }
            if i + 1 < chars.len() && chars[i] == '.' && chars[i + 1].is_ascii_digit() {
                i += 1;
                while i < chars.len() && chars[i].is_ascii_digit() {
                    i += 1;
                }
            }
            let text: String = chars[start..i].iter().collect();
            let v: f64 = text.parse().map_err(|_| fail("invalid number", Some(src), Some(start)))?;
            toks.push(Tok { k: TokKind::Num(v), pos: start });
            continue;
        }
        if c == '\'' || c == '"' {
            let start = i;
            i += 1;
            let mut s = String::new();
            while i < chars.len() && chars[i] != c {
                if chars[i] == '\\' && i + 1 < chars.len() {
                    s.push(chars[i + 1]);
                    i += 2;
                } else {
                    s.push(chars[i]);
                    i += 1;
                }
            }
            if i >= chars.len() {
                return Err(fail(&format!("unterminated string — missing a closing {c}"), Some(src), Some(start)));
            }
            i += 1;
            toks.push(Tok { k: TokKind::Str(s), pos: start });
            continue;
        }
        if c.is_ascii_alphabetic() || c == '_' {
            let start = i;
            i += 1;
            while i < chars.len() && (chars[i].is_ascii_alphanumeric() || chars[i] == '_') {
                i += 1;
            }
            let ident: String = chars[start..i].iter().collect();
            toks.push(Tok { k: TokKind::Ident(ident), pos: start });
            continue;
        }
        if i + 1 < chars.len() {
            let two: String = [chars[i], chars[i + 1]].iter().collect();
            if matches!(two.as_str(), "==" | "!=" | ">=" | "<=" | "&&" | "||") {
                toks.push(Tok { k: TokKind::Op(two), pos: i });
                i += 2;
                continue;
            }
        }
        if matches!(c, '+' | '*' | '/' | '%') {
            return Err(fail(
                &format!("arithmetic ('{c}') is not supported — the grammar is comparisons and logic; aggregate with sum(), count(), length()"),
                Some(src),
                Some(i),
            ));
        }
        if matches!(c, '>' | '<' | '!' | '-' | '(' | ')' | '[' | ']' | ',' | '.') {
            toks.push(Tok { k: TokKind::Op(c.to_string()), pos: i });
            i += 1;
            continue;
        }
        return Err(fail(&format!("unexpected character '{c}'"), Some(src), Some(i)));
    }
    toks.push(Tok { k: TokKind::Eof, pos: chars.len() });
    Ok(toks)
}

struct Parser<'a> {
    src: &'a str,
    toks: Vec<Tok>,
    p: usize,
}

impl<'a> Parser<'a> {
    fn peek(&self) -> &Tok {
        &self.toks[self.p]
    }

    fn next(&mut self) -> Tok {
        let t = self.toks[self.p].clone();
        if self.p + 1 < self.toks.len() {
            self.p += 1;
        }
        t
    }

    fn expect_op(&mut self, v: &str, what: &str) -> Result<Tok, String> {
        if self.peek().is_op(v) {
            return Ok(self.next());
        }
        Err(fail(&format!("expected '{v}' {what}"), Some(self.src), Some(self.peek().pos)))
    }

    fn parse_or(&mut self) -> Result<Expr, String> {
        let mut l = self.parse_and()?;
        while self.peek().is_op("||") {
            let pos = self.next().pos;
            let r = self.parse_and()?;
            l = Expr::Or { l: Box::new(l), r: Box::new(r), pos };
        }
        Ok(l)
    }

    fn parse_and(&mut self) -> Result<Expr, String> {
        let mut l = self.parse_cmp()?;
        while self.peek().is_op("&&") {
            let pos = self.next().pos;
            let r = self.parse_cmp()?;
            l = Expr::And { l: Box::new(l), r: Box::new(r), pos };
        }
        Ok(l)
    }

    fn parse_cmp(&mut self) -> Result<Expr, String> {
        let mut l = self.parse_unary()?;
        if matches!(&self.peek().k, TokKind::Op(s) if matches!(s.as_str(), "==" | "!=" | ">" | ">=" | "<" | "<=")) {
            let tok = self.next();
            let op = tok.text();
            let r = self.parse_unary()?;
            l = Expr::Cmp { op, l: Box::new(l), r: Box::new(r), pos: tok.pos };
            if matches!(&self.peek().k, TokKind::Op(s) if matches!(s.as_str(), "==" | "!=" | ">" | ">=" | "<" | "<=")) {
                return Err(fail(
                    "chained comparisons are not supported — split into two comparisons joined with &&",
                    Some(self.src),
                    Some(self.peek().pos),
                ));
            }
        }
        Ok(l)
    }

    fn parse_unary(&mut self) -> Result<Expr, String> {
        if self.peek().is_op("!") {
            let pos = self.next().pos;
            return Ok(Expr::Not { e: Box::new(self.parse_unary()?), pos });
        }
        if self.peek().is_op("-") {
            let pos = self.next().pos;
            return Ok(Expr::Neg { e: Box::new(self.parse_unary()?), pos });
        }
        self.parse_postfix()
    }

    fn parse_postfix(&mut self) -> Result<Expr, String> {
        let mut e = self.parse_primary()?;
        loop {
            if self.peek().is_op(".") {
                let pos = self.next().pos;
                let id = self.next();
                let TokKind::Ident(name) = id.k else {
                    return Err(fail("expected a field name after '.'", Some(self.src), Some(id.pos)));
                };
                e = Expr::Mem { obj: Box::new(e), key: MemKey::Field(name), pos };
            } else if self.peek().is_op("[") {
                let pos = self.next().pos;
                let key = self.parse_or()?;
                self.expect_op("]", "to close the index")?;
                e = Expr::Mem { obj: Box::new(e), key: MemKey::Computed(Box::new(key)), pos };
            } else {
                return Ok(e);
            }
        }
    }

    fn parse_primary(&mut self) -> Result<Expr, String> {
        let t = self.next();
        match t.k {
            TokKind::Num(v) => {
                let num = Number::from_f64(v).map(Value::Number).unwrap_or(Value::Null);
                Ok(Expr::Lit { v: num, pos: t.pos })
            }
            TokKind::Str(s) => Ok(Expr::Lit { v: Value::String(s), pos: t.pos }),
            TokKind::Ident(name) => match name.as_str() {
                "true" => Ok(Expr::Lit { v: Value::Bool(true), pos: t.pos }),
                "false" => Ok(Expr::Lit { v: Value::Bool(false), pos: t.pos }),
                "null" => Ok(Expr::Lit { v: Value::Null, pos: t.pos }),
                _ if self.peek().is_op("(") => {
                    let Some(&(_, lo, hi)) = FUNCS.iter().find(|(n, _, _)| *n == name) else {
                        return Err(fail(
                            &format!("unknown function '{name}' — available: {}", func_list()),
                            Some(self.src),
                            Some(t.pos),
                        ));
                    };
                    self.next();
                    let mut args = Vec::new();
                    if !self.peek().is_op(")") {
                        args.push(self.parse_or()?);
                        while self.peek().is_op(",") {
                            self.next();
                            args.push(self.parse_or()?);
                        }
                    }
                    self.expect_op(")", "to close the call")?;
                    if args.len() < lo || args.len() > hi {
                        let want = if lo == hi {
                            if lo == 1 { "1 argument".to_string() } else { format!("{lo} arguments") }
                        } else {
                            format!("{lo}–{hi} arguments")
                        };
                        return Err(fail(&format!("{name}() takes {want} (got {})", args.len()), Some(self.src), Some(t.pos)));
                    }
                    Ok(Expr::Call { name, args, pos: t.pos })
                }
                _ => Ok(Expr::Id { name, pos: t.pos }),
            },
            TokKind::Op(ref s) if s == "(" => {
                let e = self.parse_or()?;
                self.expect_op(")", "to close the group")?;
                Ok(e)
            }
            TokKind::Eof => Err(fail("unexpected end of expression", Some(self.src), Some(t.pos))),
            _ => Err(fail(&format!("unexpected '{}'", t.text()), Some(self.src), Some(t.pos))),
        }
    }
}

pub fn parse_expr(src: &str) -> Result<Expr, String> {
    if src.trim().is_empty() {
        return Err(fail("empty expression — write a predicate like length(value) > 0", Some(src), Some(0)));
    }
    let utf16_len = src.encode_utf16().count();
    if utf16_len > MAX_EXPR_LEN {
        return Err(fail(
            &format!("expression is {utf16_len} characters — the cap is {MAX_EXPR_LEN}; split the logic across compute steps"),
            None,
            None,
        ));
    }
    let toks = lex(src)?;
    let mut parser = Parser { src, toks, p: 0 };
    let ast = parser.parse_or()?;
    if parser.peek().k != TokKind::Eof {
        return Err(fail(
            &format!("unexpected '{}' after the expression", parser.peek().text()),
            Some(src),
            Some(parser.peek().pos),
        ));
    }
    Ok(ast)
}
