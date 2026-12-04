use std::{
    env,
    path::{Path, PathBuf},
    process::Command,
};

use crate::{page::Page, storage, Result};

pub struct FrameEditor {
    frame: PathBuf,
    makefile: PathBuf,
}

impl FrameEditor {
    pub fn from_env() -> Option<Self> {
        let id = env::var_os("PHILBY_FRAME").filter(|id| !id.is_empty())?;
        Some(Self {
            frame: PathBuf::from(env::var_os("PHILBY_FRAMES_DIR")?).join(id),
            makefile: PathBuf::from(env::var_os("PHILBY_ROOT")?).join("shared/Makefile"),
        })
    }

    pub fn open(&self, root: &Path, page: &Page) -> Result<()> {
        let file = storage::path(root, page.path())?
            .canonicalize()
            .map_err(|error| error.to_string())?;
        let output = Command::new("make")
            .current_dir(&self.frame)
            .args(["--no-print-directory", "-s", "-f"])
            .arg(&self.makefile)
            .arg("edit")
            .env("FILE", file)
            .env_remove("id")
            .env_remove("MAKEFLAGS")
            .env_remove("MFLAGS")
            .env_remove("MAKEOVERRIDES")
            .output()
            .map_err(|error| format!("Could not launch editor: {error}"))?;
        if output.status.success() {
            return Ok(());
        }
        let stderr = String::from_utf8_lossy(&output.stderr);
        Err(stderr
            .lines()
            .find(|line| !line.trim().is_empty())
            .map(str::to_owned)
            .unwrap_or_else(|| format!("Editor launch failed ({})", output.status)))
    }
}

#[cfg(test)]
mod tests {
    use super::{FrameEditor, Page};
    use std::fs;

    #[test]
    fn editor_passes_the_literal_markdown_path_to_the_frame_target() {
        let frame = tempfile::tempdir().unwrap();
        let root = frame.path().join("wiki");
        let editor = FrameEditor {
            frame: frame.path().to_owned(),
            makefile: frame.path().join("Makefile"),
        };
        fs::write(&editor.makefile, "edit:\n\t@printenv FILE > opened\n").unwrap();
        for section in ["pages", "journals"] {
            let page = Page::parse(section, "A score $(literal)".into(), String::new()).unwrap();
            let path = root.join(page.path());
            fs::create_dir_all(path.parent().unwrap()).unwrap();
            fs::write(&path, "# Score").unwrap();
            editor.open(&root, &page).unwrap();
            let opened = fs::read_to_string(frame.path().join("opened")).unwrap();
            assert_eq!(
                opened.trim_end(),
                path.canonicalize().unwrap().to_str().unwrap()
            );
        }
    }
}
