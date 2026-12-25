use super::*;
use crate::temp_dir::swarm_temp_dir;
use serde_json::json;

const PAGE: &str = "<title>Review</title>\n<ul id=\"list\"></ul>\n<script>\nswarm.onUpdate((run) => {});\n</script>\n";

fn home() -> PathBuf {
    swarm_temp_dir("template-").unwrap()
}

fn save(home: &Path, file: &str, text: &str) -> Result<String, Error> {
    let path = home.join(file);
    fs::write(&path, text).unwrap();
    author(home, &path)
}

#[test]
fn the_same_page_gives_one_name_whatever_its_line_endings() {
    let home = home();
    let crlf = save(&home, "review-board.html", &PAGE.replace('\n', "\r\n")).unwrap();
    let lf = save(&home, "review-board.html", PAGE).unwrap();
    assert_eq!(crlf, lf);
    assert_eq!(names(&home), [lf.clone()]);
    assert_eq!(fs::read_to_string(dir(&home).join(format!("{lf}.html"))).unwrap(), PAGE);
}

#[test]
fn a_changed_word_gives_a_new_name_and_keeps_the_first_page() {
    let home = home();
    let first = save(&home, "review.html", PAGE).unwrap();
    let second = save(&home, "review.html", &PAGE.replace("Review", "Reviews")).unwrap();
    assert_ne!(first, second);
    assert_eq!(load(&home, &first).unwrap(), Template { title: "Review".into(), html: PAGE.into() });
    assert_eq!(load(&home, &second).unwrap().title, "Reviews");
}

#[test]
fn a_page_already_saved_under_that_name_is_never_overwritten() {
    let home = home();
    let name = save(&home, "review.html", PAGE).unwrap();
    let path = dir(&home).join(format!("{name}.html"));
    fs::write(&path, "edited by hand").unwrap();
    let err = save(&home, "review.html", PAGE).unwrap_err().message;
    assert!(err.contains("already holds a different page"), "{err}");
    assert_eq!(fs::read_to_string(&path).unwrap(), "edited by hand");
}

#[test]
fn the_file_name_is_cleaned_up_for_the_template_name() {
    let home = home();
    for (file, start) in [("Review_Board.html", "review-board-"), ("_board.html", "board-"), ("a..b  c.v2.html", "a-b-c-v2-")] {
        let name = save(&home, file, PAGE).unwrap();
        assert_eq!(name.strip_prefix(start).map(str::len), Some(6), "{name}");
        assert!(load(&home, &name).is_some(), "{name}");
    }
    let err = save(&home, ".html", PAGE).unwrap_err().message;
    assert!(err.contains("no name to use"), "{err}");
}

#[test]
fn a_page_that_breaks_a_rule_is_refused_with_its_line_and_the_fix() {
    let home = home();
    let with = |line: &str| PAGE.replace("<ul id=\"list\"></ul>", line);
    for (page, line, fix) in [
        (PAGE.replace("<title>Review</title>", ""), 1, "no <title>"),
        (PAGE.replace("Review", "  "), 1, "no <title>"),
        (PAGE.replace("onUpdate", "onChange"), 1, "swarm.onUpdate("),
        (with("<link rel=stylesheet href=a.css>"), 2, "<style>"),
        (with("<BASE href=x>"), 2, "<base>"),
        (with("<iframe src=x></iframe>"), 2, "<iframe>"),
        (with("<meta charset=utf-8 http-equiv=refresh>"), 2, "http-equiv"),
        (with("<style>@import 'a.css';</style>"), 2, "@import"),
        (with("<img src=\"https://example.com/a.png\">"), 2, "data:"),
        (with("<script src='//example.com/a.js'></script>"), 2, "data:"),
        (with("<form action=http://example.com></form>"), 2, "data:"),
        (with("<img srcset=\"data:x 1x, https://example.com/a.png 2x\">"), 2, "srcset"),
        (with("<style>p { background: url( 'https://example.com/a.png') }</style>"), 2, "data:"),
    ] {
        let err = save(&home, "page.html", &page).unwrap_err().message;
        assert!(err.contains(&format!("line {line}: ")) && err.contains(fix), "{fix}: {err}");
    }
    assert!(names(&home).is_empty());
    save(&home, "page.html", &with("<a href=\"https://example.com\">read more</a>")).unwrap();
}

#[test]
fn a_page_too_large_or_not_text_is_refused() {
    let home = home();
    let filler = "x".repeat(MAX_BYTES - PAGE.len());
    save(&home, "page.html", &format!("{PAGE}{filler}")).unwrap();
    let err = save(&home, "page.html", &format!("{PAGE}{filler}x")).unwrap_err().message;
    assert!(err.contains("257 KB") && err.contains("256 KB"), "{err}");

    let path = home.join("latin.html");
    fs::write(&path, [PAGE.as_bytes(), &[0xe9]].concat()).unwrap();
    let err = author(&home, &path).unwrap_err().message;
    assert!(err.contains("line 6: save the file as UTF-8"), "{err}");
}

#[test]
fn a_name_cannot_reach_outside_the_folder() {
    let home = home();
    fs::create_dir_all(dir(&home)).unwrap();
    fs::write(home.join("x-3f9a1c.html"), PAGE).unwrap();
    assert_eq!(load(&home, "../x-3f9a1c"), None);
    assert_eq!(load(&home, "..\\x-3f9a1c"), None);
}

#[test]
fn an_unknown_name_is_refused_with_the_saved_ones() {
    let home = home();
    let manifest = |name: &str| json!({ "template": { "use": name, "reads": ["a"] } });
    let err = refuse_unknown(&manifest("gone-3f9a1c"), &home).unwrap_err().message;
    assert!(err.contains("saved: none yet"), "{err}");
    let name = save(&home, "review.html", PAGE).unwrap();
    let err = refuse_unknown(&manifest("gone-3f9a1c"), &home).unwrap_err().message;
    assert!(err.contains(&name) && err.contains("swarm template --author"), "{err}");
    refuse_unknown(&manifest(&name), &home).unwrap();
    refuse_unknown(&json!({ "tasks": [] }), &home).unwrap();
    assert!(refuse_unknown(&manifest("{{args.page}}"), &home).is_err());
}
