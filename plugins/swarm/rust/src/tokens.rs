use serde_json::Value;

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct Tokens {
    pub input: u64,
    pub output: u64,
    pub cache_creation: u64,
    pub cache_read: u64,
}

impl Tokens {
    pub fn from_value(v: &Value) -> Option<Self> {
        let obj = v.as_object()?;
        let num = |k: &str| obj.get(k).and_then(Value::as_u64).unwrap_or(0);
        Some(Self {
            input: num("input"),
            output: num("output"),
            cache_creation: num("cacheCreation"),
            cache_read: num("cacheRead"),
        })
    }

    pub fn add(self, other: Self) -> Self {
        Self {
            input: self.input + other.input,
            output: self.output + other.output,
            cache_creation: self.cache_creation + other.cache_creation,
            cache_read: self.cache_read + other.cache_read,
        }
    }

    pub fn total(self) -> u64 {
        self.input + self.output + self.cache_creation + self.cache_read
    }

    pub fn work(self) -> u64 {
        self.input + self.output + self.cache_creation
    }
}

pub fn work_tokens(t: Option<Tokens>) -> u64 {
    t.map_or(0, Tokens::work)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn token_arithmetic_matches_js() {
        let a = Tokens::from_value(&json!({ "input": 100, "output": 50, "cacheCreation": 20, "cacheRead": 900 })).unwrap();
        assert_eq!(a.work(), 170);
        assert_eq!(a.total(), 1070);
        let b = a.add(Tokens { input: 10, output: 5, cache_creation: 0, cache_read: 100 });
        assert_eq!(b.work(), 185);
        assert_eq!(b.total(), 1185);
    }
}
