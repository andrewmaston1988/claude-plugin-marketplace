/// Port of `codexModelProblem` (`src/providers.mjs:81-88`).
pub fn codex_model_problem(model: &str) -> Option<String> {
    if model.is_empty() {
        return None;
    }
    if model.contains(':') {
        return Some(format!(
            "model '{model}' carries an Ollama tag (a \":suffix\") — provider \"codex\" takes a Codex model id such as \"gpt-5\""
        ));
    }
    None
}
