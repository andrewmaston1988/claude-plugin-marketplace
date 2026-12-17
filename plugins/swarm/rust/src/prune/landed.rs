use std::collections::HashSet;
use std::path::Path;
use std::sync::OnceLock;

use crate::git::{git, git_input, is_ancestor, rev_parse_commit, symbolic_head};

const TOUCHING_SCAN_CAP: usize = 20;
const ARGV_PATH_BUDGET: usize = 8000;

fn owned_lines(out: &crate::process::ShellOutput) -> Vec<String> {
    out.stdout_lines().map(str::to_string).collect()
}

pub fn is_swarm_ref(refname: &str, prefix: &str) -> bool {
    let bare = if let Some(s) = refname.strip_prefix("refs/heads/") {
        s
    } else if let Some(rest) = refname.strip_prefix("refs/remotes/") {
        match rest.split_once('/') {
            Some((_, tail)) => tail,
            None => rest,
        }
    } else {
        refname
    };
    bare.starts_with(prefix)
}

#[derive(Debug, Clone)]
pub struct DefaultBranch {
    pub remote: String,
    pub name: String,
}

pub fn default_branch(repo: &Path) -> Option<DefaultBranch> {
    let heads = git(
        &["for-each-ref", "--format=%(refname) %(symref)", "refs/remotes"],
        repo,
    );
    if heads.status != Some(0) || heads.stdout.trim().is_empty() {
        return None;
    }
    for line in heads.stdout.lines() {
        let mut parts = line.trim().split_whitespace();
        let refname = parts.next()?;
        let target = parts.next().unwrap_or("");
        if refname.ends_with("/HEAD") {
            if let Some(rest) = target.strip_prefix("refs/remotes/") {
                if let Some((remote, name)) = rest.split_once('/') {
                    if !remote.is_empty() && !name.is_empty() {
                        return Some(DefaultBranch {
                            remote: remote.to_string(),
                            name: name.to_string(),
                        });
                    }
                }
            }
        }
    }
    None
}

pub fn default_branch_name(repo: &Path) -> Option<String> {
    default_branch(repo).map(|b| b.name)
}

pub fn default_commits(repo: &Path) -> Vec<String> {
    let Some(found) = default_branch(repo) else {
        return Vec::new();
    };
    let mut commits = Vec::new();
    for r_ref in [
        format!("refs/heads/{}", found.name),
        format!("refs/remotes/{}/{}", found.remote, found.name),
    ] {
        if let Some(sha) = rev_parse_commit(repo, &r_ref) {
            if !commits.iter().any(|c| c == &sha) {
                commits.push(sha);
            }
        }
    }
    commits
}

pub fn candidate_bases(repo: &Path, prefix: &str) -> Result<Vec<String>, String> {
    let mut refs = Vec::new();
    if let Some(found) = default_branch(repo) {
        refs.push(format!("refs/remotes/{}/{}", found.remote, found.name));
        refs.push(format!("refs/heads/{}", found.name));
    }
    let mut detached = None;
    if let Some(head) = symbolic_head(repo) {
        refs.push(head);
    } else {
        let sha = git(&["rev-parse", "HEAD"], repo);
        if sha.status != Some(0) || sha.stdout.trim().is_empty() {
            return Err("rev-parse HEAD failed".to_string());
        }
        detached = Some(sha.stdout.trim().to_string());
    }

    let mut bases = Vec::new();
    let mut seen = HashSet::new();
    for r_ref in refs {
        if is_swarm_ref(&r_ref, prefix) {
            continue;
        }
        if let Some(sha) = rev_parse_commit(repo, &r_ref) {
            if seen.insert(sha.clone()) {
                bases.push(sha);
            }
        }
    }
    if let Some(d) = detached {
        if seen.insert(d.clone()) {
            bases.push(d);
        }
    }
    Ok(bases)
}

pub fn reachable(branch: &str, repo: &Path, prefix: &str) -> Result<bool, String> {
    let r = git(
        &[
            "for-each-ref",
            "--contains",
            branch,
            "--format=%(refname)",
            "refs/heads",
            "refs/remotes",
        ],
        repo,
    );
    if r.status != Some(0) {
        return Err(format!("for-each-ref --contains {branch} failed"));
    }
    let self_ref = format!("refs/heads/{branch}");
    Ok(r.stdout_lines()
        .any(|refname| refname != self_ref && !is_swarm_ref(refname, prefix)))
}

#[derive(Clone, Copy)]
struct MergeTreeSupport {
    write_tree: bool,
    batch: bool,
}

fn merge_tree_support(repo: &Path) -> Result<MergeTreeSupport, String> {
    static CACHE: OnceLock<Option<MergeTreeSupport>> = OnceLock::new();
    let cached = CACHE.get_or_init(|| {
        let r = git(&["version"], repo);
        if r.status != Some(0) {
            return None;
        }
        let mut nums = r
            .stdout
            .split(|c: char| !c.is_ascii_digit())
            .filter(|s| !s.is_empty())
            .filter_map(|s| s.parse::<u32>().ok());
        let major = nums.next()?;
        let minor = nums.next()?;
        let at_least = |mj, mn| major > mj || (major == mj && minor >= mn);
        Some(MergeTreeSupport {
            write_tree: at_least(2, 38),
            batch: at_least(2, 39),
        })
    });
    cached.ok_or_else(|| "git version unreadable".to_string())
}

fn has_merge_driver(files: &[String], repo: &Path) -> Result<bool, String> {
    if files.is_empty() {
        return Ok(false);
    }
    let mut input = files.join("\0");
    input.push('\0');
    let r = git_input(&["check-attr", "--stdin", "-z", "merge"], repo, &input);
    if r.status != Some(0) {
        return Err("check-attr merge failed".to_string());
    }
    let parts: Vec<&str> = r.stdout.split('\0').collect();
    let mut i = 0;
    while i + 2 < parts.len() {
        if !parts[i + 2].is_empty() && parts[i + 2] != "unspecified" {
            return Ok(true);
        }
        i += 3;
    }
    Ok(false)
}

pub fn absorbed_at(commit: &str, branch: &str, repo: &Path) -> Result<bool, String> {
    let merged = git(&["merge-tree", "--write-tree", commit, branch], repo);
    if merged.status == Some(1) {
        return Ok(false);
    }
    if merged.status != Some(0) {
        return Err("merge-tree failed".to_string());
    }
    let spec = format!("{commit}^{{tree}}");
    let tree = git(&["rev-parse", &spec], repo);
    if tree.status != Some(0) {
        return Err("rev-parse tree failed".to_string());
    }
    let written = merged.stdout.lines().next().unwrap_or("").trim();
    let expected = tree.stdout.lines().next().unwrap_or("").trim();
    Ok(!written.is_empty() && written == expected)
}

fn is_hex_oid(s: &str) -> bool {
    (s.len() == 40 || s.len() == 64) && s.bytes().all(|b| b.is_ascii_hexdigit())
}

fn absorbed_batch(
    commits: &[String],
    branch: &str,
    repo: &Path,
    files: &[String],
) -> Result<bool, String> {
    let specs: Vec<String> = commits.iter().map(|c| format!("{c}^{{tree}}")).collect();
    let mut rev_args: Vec<&str> = vec!["rev-parse"];
    rev_args.extend(specs.iter().map(String::as_str));
    let trees_res = git(&rev_args, repo);
    if trees_res.status != Some(0) {
        return Err("rev-parse batch failed".to_string());
    }
    let trees = owned_lines(&trees_res);
    if trees.len() != commits.len() {
        return Err("truncated rev-parse batch".to_string());
    }
    let mut input = String::new();
    for c in commits {
        input.push_str(&format!("{c} {branch}\n"));
    }
    let merged = git_input(&["merge-tree", "--write-tree", "--stdin", "-z"], repo, &input);
    let fields: Vec<&str> = merged.stdout.split('\0').collect();
    let mut idx = 0usize;
    let take = |i: &mut usize| -> Result<&str, String> {
        if *i + 1 >= fields.len() {
            return Err("truncated merge-tree batch".to_string());
        }
        let v = fields[*i];
        *i += 1;
        Ok(v)
    };
    for expected_tree in &trees {
        let status = take(&mut idx)?;
        let tree = take(&mut idx)?;
        if (status != "0" && status != "1") || !is_hex_oid(tree) {
            return Err("malformed merge-tree batch row".to_string());
        }
        if status == "0" {
            while !take(&mut idx)?.is_empty() {}
            while !take(&mut idx)?.is_empty() {}
        } else if !take(&mut idx)?.is_empty() {
            return Err("malformed clean merge-tree row".to_string());
        }
        if status == "1" && tree == expected_tree {
            return Ok(files.is_empty() || !has_merge_driver(files, repo)?);
        }
    }
    if idx + 1 < fields.len() {
        return Err("extra merge-tree batch rows".to_string());
    }
    if merged.status != Some(0) {
        return Err("merge-tree batch failed".to_string());
    }
    Ok(false)
}

fn path_chunks(paths: &[String]) -> Vec<Vec<&str>> {
    let mut chunks = Vec::new();
    let mut cur: Vec<&str> = Vec::new();
    let mut used = 0usize;
    for p in paths {
        if !cur.is_empty() && used + p.len() + 1 > ARGV_PATH_BUDGET {
            chunks.push(cur);
            cur = Vec::new();
            used = 0;
        }
        cur.push(p.as_str());
        used += p.len() + 1;
    }
    if !cur.is_empty() {
        chunks.push(cur);
    }
    chunks
}

fn touching_commits(
    fork: &str,
    base: &str,
    files: &[String],
    repo: &Path,
) -> Result<Vec<String>, String> {
    let chunks = path_chunks(files);
    let range = format!("{fork}..{base}");
    let mut found = HashSet::new();
    let mut from_log = Vec::new();
    for chunk in &chunks {
        let mut args = vec!["log", "--first-parent", "--format=%H", &range, "--"];
        args.extend(chunk.iter().copied());
        let log = git(&args, repo);
        if log.status != Some(0) {
            return Err("git log failed".to_string());
        }
        for sha in owned_lines(&log) {
            found.insert(sha.clone());
            from_log.push(sha);
        }
    }
    if chunks.len() == 1 {
        from_log.truncate(TOUCHING_SCAN_CAP);
        return Ok(from_log);
    }
    let rev = git(&["rev-list", "--first-parent", &range], repo);
    if rev.status != Some(0) {
        return Err("git rev-list failed".to_string());
    }
    Ok(owned_lines(&rev)
        .into_iter()
        .filter(|s| found.contains(s))
        .take(TOUCHING_SCAN_CAP)
        .collect())
}

pub fn absorbed(base: &str, branch: &str, repo: &Path) -> Result<bool, String> {
    let support = merge_tree_support(repo)?;
    if !support.write_tree {
        return Ok(false);
    }
    let mb = git(&["merge-base", base, branch], repo);
    if mb.status == Some(1) {
        return Ok(false);
    }
    if mb.status != Some(0) {
        return Err("merge-base failed".to_string());
    }
    let fork = mb.stdout.trim();
    let diff = git(&["diff", "--name-only", fork, branch], repo);
    if diff.status != Some(0) {
        return Err("diff --name-only failed".to_string());
    }
    let files = owned_lines(&diff);
    if support.batch {
        let mut commits = vec![base.to_string()];
        if !files.is_empty() {
            commits.extend(touching_commits(fork, base, &files, repo)?);
        }
        return absorbed_batch(&commits, branch, repo, &files);
    }
    if absorbed_at(base, branch, repo)? && !has_merge_driver(&files, repo)? {
        return Ok(true);
    }
    if files.is_empty() {
        return Ok(false);
    }
    for c in touching_commits(fork, base, &files, repo)? {
        if absorbed_at(&c, branch, repo)? && !has_merge_driver(&files, repo)? {
            return Ok(true);
        }
    }
    Ok(false)
}

pub fn landed_on_default(sha: &str, repo: &Path, bases: &[String]) -> bool {
    if bases.is_empty() {
        return false;
    }
    let Some(csha) = rev_parse_commit(repo, sha) else {
        return false;
    };
    for base in bases {
        match is_ancestor(repo, &csha, base) {
            Some(true) => return true,
            Some(false) => {}
            None => return false,
        }
    }
    bases
        .iter()
        .any(|base| absorbed(base, &csha, repo).unwrap_or(false))
}

/// Returns `Some(0)` when landed, `Some(n)` for n >= 1 unlanded commits, or `None` for Infinity/unmeasurable.
pub fn unlanded_count(branch: &str, repo: &Path, prefix: &str, extra_bases: &[String]) -> Option<usize> {
    if reachable(branch, repo, prefix).ok()? {
        return Some(0);
    }
    let own = rev_parse_commit(repo, branch);
    let mut seen = HashSet::new();
    let mut extras = Vec::new();
    for sha in extra_bases {
        let Some(resolved) = rev_parse_commit(repo, sha) else {
            continue;
        };
        if own.as_deref() == Some(resolved.as_str()) || !seen.insert(resolved.clone()) {
            continue;
        }
        extras.push(resolved);
    }
    for base in &extras {
        if absorbed(base, branch, repo).ok()? {
            return Some(0);
        }
    }
    let defaults = candidate_bases(repo, prefix).ok()?;
    for base in &defaults {
        if seen.contains(base) {
            continue;
        }
        if absorbed(base, branch, repo).ok()? {
            return Some(0);
        }
    }
    let first_default = defaults.first()?;
    let cherry = git(&["cherry", first_default, branch], repo);
    if cherry.status != Some(0) {
        return None;
    }
    let count = cherry.stdout_lines().filter(|l| l.starts_with('+')).count();
    Some(count.max(1))
}
