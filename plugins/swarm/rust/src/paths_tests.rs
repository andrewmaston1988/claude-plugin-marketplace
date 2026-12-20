
    use super::*;
    use std::fs;
    use std::sync::atomic::{AtomicUsize, Ordering};

    fn temp_dir() -> PathBuf {
        static NEXT: AtomicUsize = AtomicUsize::new(0);
        let dir = env::temp_dir().join(format!(
            "swarm paths {} {}",
            std::process::id(),
            NEXT.fetch_add(1, Ordering::Relaxed)
        ));
        fs::create_dir_all(&dir).unwrap();
        clean(dir.canonicalize().unwrap())
    }

    #[cfg(unix)]
    fn directory_link(target: &Path, link: &Path) {
        std::os::unix::fs::symlink(target, link).unwrap();
    }

    #[cfg(windows)]
    fn directory_link(target: &Path, link: &Path) {
        let status = std::process::Command::new("cmd")
            .args(["/C", "mklink", "/J"])
            .arg(link)
            .arg(target)
            .status()
            .unwrap();
        if !status.success() {
            std::os::windows::fs::symlink_dir(target, link).unwrap();
        }
    }

    fn remove_link(link: &Path) {
        #[cfg(unix)]
        fs::remove_file(link).unwrap();
        #[cfg(windows)]
        fs::remove_dir(link).unwrap();
    }

    #[test]
    fn normalize_collapses_duplicate_separators_and_parent_dirs() {
        let base = temp_dir();
        let expected = base.join("child");
        let doubled = format!("{}//missing//..//child//", base.to_str().unwrap());
        assert_eq!(normalize(Path::new(&doubled)).unwrap(), expected);
        fs::remove_dir_all(&base).unwrap();
    }

    #[test]
    fn normalize_resolves_an_existing_directory_link_to_its_physical_path() {
        let base = temp_dir();
        let real = base.join("real");
        fs::create_dir_all(&real).unwrap();
        let link = base.join("link");
        directory_link(&real, &link);
        assert_eq!(normalize(&link).unwrap(), real);
        remove_link(&link);
        fs::remove_dir_all(&base).unwrap();
    }

    #[test]
    fn state_dir_canonicalizes_explicit_paths() {
        let base = temp_dir();
        let plugin = base.join("plugin");
        let absolute = base.join("absolute-state");
        let relative = plugin.join("relative-state");
        fs::create_dir_all(&absolute).unwrap();
        fs::create_dir_all(&relative).unwrap();
        assert_eq!(
            state_dir(&plugin, Some(absolute.clone().into_os_string())).unwrap(),
            absolute
        );
        assert_eq!(
            state_dir(&plugin, Some(OsString::from("relative-state"))).unwrap(),
            relative
        );
        let missing = plugin.join("missing-state");
        assert_eq!(
            state_dir(&plugin, Some(OsString::from("missing-state//"))).unwrap(),
            missing
        );
        fs::remove_dir_all(&base).unwrap();
    }

    #[test]
    fn plugin_root_canonicalizes_explicit_links_and_parent_segments() {
        let base = temp_dir();
        let plugin = base.join("plugin");
        fs::create_dir_all(plugin.join("bin")).unwrap();
        let link = base.join("plugin-link");
        directory_link(&plugin, &link);
        assert_eq!(
            plugin_root(Some(link.into_os_string())).unwrap(),
            plugin
        );
        assert_eq!(
            plugin_root(Some(plugin.join("bin").join("..").into_os_string())).unwrap(),
            plugin
        );
        remove_link(&base.join("plugin-link"));
        fs::remove_dir_all(&base).unwrap();
    }

    #[test]
    fn state_dir_uses_platform_native_absolute_rules() {
        let base = temp_dir();
        let plugin = base.join("plugin");
        fs::create_dir_all(&plugin).unwrap();

        // Only a fully qualified path on the running platform is used as given;
        // everything else is anchored beneath the plugin root, never against
        // the caller's current drive or working directory.
        #[cfg(unix)]
        let cases: &[(&str, PathBuf)] = &[
            ("state", plugin.join("state")),
            ("X:/sw", plugin.join("X:/sw")),
            ("\\state", plugin.join("state")),
            ("C:sw", plugin.join("C:sw")),
            ("/mnt/c/state", PathBuf::from("/mnt/c/state")),
            ("/", PathBuf::from("/")),
        ];
        #[cfg(windows)]
        let cases: &[(&str, PathBuf)] = &[
            ("state", plugin.join("state")),
            ("X:/state", PathBuf::from("X:/state")),
            ("\\state", plugin.join("state")),
            ("/mnt/c/state", plugin.join("mnt/c/state")),
            ("C:sw", plugin.join("sw")),
            ("X:/", PathBuf::from("X:/")),
        ];
        for (input, expected) in cases {
            let actual = state_dir(&plugin, Some(OsString::from(input))).unwrap();
            assert_eq!(&actual, expected, "{input}");
            assert!(actual.is_absolute(), "{input}");
        }

        // A root keeps its separator so `fetch/<key>` stays beneath it.
        let spelling = OsString::from(if cfg!(windows) { "X:/" } else { "/" });
        let root = state_dir(&plugin, Some(spelling.clone())).unwrap();
        assert_eq!(state_env(&root), spelling);
        assert!(root.join("fetch").is_absolute());

        fs::remove_dir_all(&base).unwrap();
    }

    #[test]
    fn state_dir_does_not_depend_on_the_working_directory() {
        let base = temp_dir();
        let plugin = base.join("plugin");
        fs::create_dir_all(base.join("one")).unwrap();
        fs::create_dir_all(base.join("two")).unwrap();
        let original = env::current_dir().unwrap();
        let sample = |cwd: &Path| {
            env::set_current_dir(cwd).unwrap();
            ["state", "X:/sw", "\\state", "C:sw", "/mnt/c/state"]
                .map(|value| state_dir(&plugin, Some(value.into())).unwrap())
        };
        let one = sample(&base.join("one"));
        let two = sample(&base.join("two"));
        env::set_current_dir(original).unwrap();
        assert_eq!(one, two);
        fs::remove_dir_all(&base).unwrap();
    }

    #[test]
    fn stored_path_keeps_roots_and_collapses_separators() {
        for (input, expected) in [
            ("/", "/"),
            ("//", "/"),
            ("X:/", "X:/"),
            ("X:\\", "X:/"),
            ("X:\\a\\\\b\\", "X:/a/b"),
            ("/a//b/", "/a/b"),
            ("//server/share/", "//server/share"),
        ] {
            assert_eq!(stored_path(input), expected, "{input}");
        }
    }

    #[test]
    fn install_key_path_is_one_physical_spelling_and_keeps_roots() {
        #[cfg(unix)]
        assert_eq!(install_key_path(Path::new("/")).as_deref(), Some("/"));
        #[cfg(windows)]
        if Path::new("C:\\").exists() {
            assert_eq!(install_key_path(Path::new("C:\\")).as_deref(), Some("c:/"));
        }

        let base = temp_dir();
        let real = base.join("spaced install");
        fs::create_dir_all(&real).unwrap();
        let link = base.join("alias install");
        directory_link(&real, &link);
        let expected = real.canonicalize().unwrap();
        let expected = expected.to_str().unwrap();
        // Windows canonicalize returns the verbatim `\\?\C:\` form; the key drops it.
        #[cfg(windows)]
        let expected = expected.strip_prefix(r"\\?\").unwrap_or(expected);
        let expected = expected.replace('\\', "/");
        let expected = if cfg!(windows) { expected.to_ascii_lowercase() } else { expected };
        // A spaced path, a symlink/junction alias and a lexical detour all name
        // one install and must produce one key spelling.
        for spelling in [&real, &link, &real.join(".").join("..").join("spaced install")] {
            assert_eq!(install_key_path(spelling).as_deref(), Some(expected.as_str()));
        }
        remove_link(&link);
        fs::remove_dir_all(&base).unwrap();
    }

    #[test]
    fn state_dir_collapses_parent_segments_lexically() {
        let base = temp_dir();
        let plugin = base.join("plugin");
        fs::create_dir_all(&plugin).unwrap();
        // The intermediate does not exist, so canonicalize cannot resolve it; the
        // lexical collapse is the spelling Node's config-home must also produce.
        let raw = format!("{}/missing/../state", plugin.to_str().unwrap());
        assert_eq!(
            state_dir(&plugin, Some(OsString::from(raw))).unwrap(),
            plugin.join("state")
        );
        fs::remove_dir_all(&base).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn resolve_from_translates_windows_drive_paths_on_unix() {
        assert_eq!(
            resolve_from(Path::new("/mnt/c/code/.scratch"), "C:/code/aegis-noir"),
            PathBuf::from("/mnt/c/code/aegis-noir")
        );
        assert_eq!(
            resolve_from(Path::new("/mnt/c/code/aegis-noir"), "sub/dir"),
            PathBuf::from("/mnt/c/code/aegis-noir/sub/dir")
        );
    }
