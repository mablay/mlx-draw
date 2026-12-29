"""Tests for the documentation and reference checker."""

from __future__ import annotations

import importlib.util
import sys
from pathlib import Path

_SCRIPT_PATH = Path(__file__).resolve().parents[1] / "scripts" / "doc_check.py"
_spec = importlib.util.spec_from_file_location("doc_check", _SCRIPT_PATH)
assert _spec is not None and _spec.loader is not None
doc_check = importlib.util.module_from_spec(_spec)
sys.modules["doc_check"] = doc_check
_spec.loader.exec_module(doc_check)

SECTION = "\u00a7"
MARKER = doc_check.DOC_MARKER


def run_check(root: Path) -> list:
    return doc_check.check(root)


def codes(issues: list) -> set[str]:
    return {issue.code for issue in issues}


def write(root: Path, rel: str, content: str) -> None:
    path = root / rel
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(content, encoding="utf-8")


class TestGithubSlug:
    def test_numbered_heading(self):
        assert doc_check.github_slug("2. Persistence") == "2-persistence"

    def test_punctuation_and_case(self):
        assert (
            doc_check.github_slug("Known gaps (recorded, not intended)")
            == "known-gaps-recorded-not-intended"
        )

    def test_collapses_spaces(self):
        assert doc_check.github_slug("  A   B  ") == "a---b"


class TestMarkdownLinks:
    def test_valid_link_and_anchor(self, tmp_path):
        write(tmp_path, "docs/a.md", "[x](./b.md#2-persistence)\n")
        write(tmp_path, "docs/b.md", "## 2. Persistence\n")
        assert run_check(tmp_path) == []

    def test_missing_file(self, tmp_path):
        write(tmp_path, "docs/a.md", "[x](./missing.md)\n")
        issues = run_check(tmp_path)
        assert codes(issues) == {"MISSING_FILE"}

    def test_missing_anchor(self, tmp_path):
        write(tmp_path, "docs/a.md", "[x](./b.md#gone)\n")
        write(tmp_path, "docs/b.md", "## Real\n")
        issues = run_check(tmp_path)
        assert codes(issues) == {"MISSING_ANCHOR"}
        assert issues[0].file == "docs/a.md"

    def test_renamed_heading_breaks_reference(self, tmp_path):
        write(tmp_path, "docs/a.md", "[x](./b.md#old-name)\n")
        write(tmp_path, "docs/b.md", "## New Name\n")
        assert codes(run_check(tmp_path)) == {"MISSING_ANCHOR"}

    def test_removed_heading_breaks_reference(self, tmp_path):
        write(tmp_path, "docs/a.md", "[x](#section)\n\nBody without headings.\n")
        assert codes(run_check(tmp_path)) == {"MISSING_ANCHOR"}

    def test_repo_escape_rejected(self, tmp_path):
        write(
            tmp_path,
            "docs/frontend/a.md",
            "[x](../../../outside.md)\n[esc](../../../docs/b.md)\n",
        )
        issues = run_check(tmp_path)
        assert codes(issues) == {"REPO_ESCAPE"}

    def test_explicit_html_anchor(self, tmp_path):
        write(
            tmp_path,
            "docs/a.md",
            '[x](#stable)\n\n<a id="stable"></a>\n',
        )
        assert run_check(tmp_path) == []

    def test_self_anchor(self, tmp_path):
        write(tmp_path, "docs/a.md", "[jump](#top)\n\n## Top\n")
        assert run_check(tmp_path) == []

    def test_external_link_ignored(self, tmp_path):
        write(tmp_path, "docs/a.md", "[x](https://example.com/missing.md)\n")
        assert run_check(tmp_path) == []

    def test_duplicate_heading_slugs(self, tmp_path):
        write(
            tmp_path,
            "docs/a.md",
            "[one](#dup)\n[two](#dup-1)\n\n## Dup\n\n## Dup\n",
        )
        assert run_check(tmp_path) == []


class TestReferenceMarker:
    def test_valid_reference(self, tmp_path):
        write(tmp_path, "docs/guide.md", "## 4. Layers\n")
        write(
            tmp_path,
            "web/src/x.ts",
            "// " + MARKER + " docs/guide.md#4-layers\n",
        )
        assert run_check(tmp_path) == []

    def test_missing_target_file(self, tmp_path):
        write(tmp_path, "web/src/x.ts", "// " + MARKER + " docs/gone.md\n")
        assert codes(run_check(tmp_path)) == {"MISSING_FILE"}

    def test_missing_fragment(self, tmp_path):
        write(tmp_path, "docs/guide.md", "## Real\n")
        write(
            tmp_path,
            "web/src/x.ts",
            "// " + MARKER + " docs/guide.md#wrong\n",
        )
        assert codes(run_check(tmp_path)) == {"MISSING_ANCHOR"}

    def test_repo_escape(self, tmp_path):
        write(tmp_path, "web/src/x.ts", "// " + MARKER + " ../outside.md\n")
        assert codes(run_check(tmp_path)) == {"REPO_ESCAPE"}

    def test_non_markdown_target_rejected(self, tmp_path):
        write(tmp_path, "web/src/x.ts", "// " + MARKER + " package.json\n")
        assert codes(run_check(tmp_path)) == {"MISSING_FILE"}

    def test_reference_outside_comment_ignored(self, tmp_path):
        write(tmp_path, "web/src/x.ts", "const s = 'x';\n")
        assert run_check(tmp_path) == []


class TestLegacySectionShorthand:
    def test_python_hash_comment(self, tmp_path):
        write(tmp_path, "backend/a.py", "# per requirements " + SECTION + "2\n")
        assert codes(run_check(tmp_path)) == {"LEGACY_SECTION_REF"}

    def test_python_docstring(self, tmp_path):
        write(
            tmp_path,
            "backend/a.py",
            '"""Summary\n\n    ux-layout ' + SECTION + "4 rules.\n    \"\"\"\n",
        )
        assert codes(run_check(tmp_path)) == {"LEGACY_SECTION_REF"}

    def test_typescript_line_comment(self, tmp_path):
        write(tmp_path, "web/src/a.ts", "// ux-layout " + SECTION + "4\n")
        assert codes(run_check(tmp_path)) == {"LEGACY_SECTION_REF"}

    def test_typescript_block_comment(self, tmp_path):
        write(
            tmp_path,
            "web/src/a.ts",
            "/*\n * requirements " + SECTION + "3\n */\n",
        )
        assert codes(run_check(tmp_path)) == {"LEGACY_SECTION_REF"}

    def test_vue_html_comment(self, tmp_path):
        write(
            tmp_path,
            "web/src/a.vue",
            "<template>\n  <!-- panels " + SECTION + "2 -->\n</template>\n",
        )
        assert codes(run_check(tmp_path)) == {"LEGACY_SECTION_REF"}

    def test_string_literal_not_flagged(self, tmp_path):
        write(tmp_path, "web/src/a.ts", "const text = 'x " + SECTION + "';\n")
        assert run_check(tmp_path) == []


class TestUntaggedDocMention:
    def test_plain_path_mention_in_comment_rejected(self, tmp_path):
        write(tmp_path, "web/src/a.ts", "// see docs/guide.md for details\n")
        assert codes(run_check(tmp_path)) == {"UNTAGGED_DOC_REF"}

    def test_marker_target_not_flagged(self, tmp_path):
        write(tmp_path, "docs/guide.md", "## Guide\n")
        write(
            tmp_path,
            "web/src/a.ts",
            "// " + MARKER + " docs/guide.md\n",
        )
        assert run_check(tmp_path) == []


class TestCommentExtraction:
    def test_python_hash_not_in_string(self, tmp_path):
        write(tmp_path, "backend/a.py", "x = 'a#not-a-comment'\n")
        assert run_check(tmp_path) == []

    def test_typescript_string_not_comment(self, tmp_path):
        write(tmp_path, "web/src/a.ts", "const u = 'http://x/y';\n")
        assert run_check(tmp_path) == []

    def test_vue_script_comment_extracted(self, tmp_path):
        write(
            tmp_path,
            "web/src/a.vue",
            "<script setup>\n// docs " + SECTION + "4\n</script>\n",
        )
        assert codes(run_check(tmp_path)) == {"LEGACY_SECTION_REF"}

    def test_vue_template_text_not_comment(self, tmp_path):
        write(
            tmp_path,
            "web/src/a.vue",
            "<template><p>text " + SECTION + " stays</p></template>\n",
        )
        assert run_check(tmp_path) == []

    def test_line_numbers_match_source(self, tmp_path):
        write(
            tmp_path,
            "web/src/a.ts",
            "const a = 1;\nconst b = 2;\n// ux " + SECTION + "4\n",
        )
        issues = run_check(tmp_path)
        assert issues[0].line == 3


class TestExclusions:
    def test_excluded_directories_skipped(self, tmp_path):
        for rel in (
            "node_modules/a.md",
            "node_modules/a.ts",
            ".hidden/a.md",
            ".hidden/a.ts",
            "dist/a.ts",
            "web/dist/a.ts",
            "coverage/a.ts",
            "test-results/a.ts",
            "backend/mlxdraw_backend/pipeline/mlx_vendor/a.py",
            "backend/mlxdraw_backend/pipeline/mlx_vendor/a.md",
        ):
            write(tmp_path, rel, "[" + SECTION + "](./missing.md)\n")
        assert run_check(tmp_path) == []

    def test_only_the_shared_part_of_experiments_is_scanned(self, tmp_path):
        for rel in (
            "experiments/README.md",
            "experiments/lib/a.md",
            "experiments/261223-outpainting/README.md",
        ):
            write(tmp_path, rel, "[a](./missing.md)\n")
        assert {issue.file for issue in run_check(tmp_path)} == {
            "experiments/README.md",
            "experiments/lib/a.md",
        }


class TestLineLimit:
    def make_doc(self, line_count: int) -> str:
        return "\n".join(f"line {n}" for n in range(1, line_count + 1)) + "\n"

    def test_oversized_contract_rejected(self, tmp_path):
        write(tmp_path, "docs/big.md", self.make_doc(201))
        issues = run_check(tmp_path)
        assert codes(issues) == {"LINE_LIMIT"}
        assert issues[0].line == 201

    def test_exactly_200_lines_passes(self, tmp_path):
        write(tmp_path, "docs/ok.md", self.make_doc(200))
        assert run_check(tmp_path) == []

    def test_subfolders_are_not_exempt(self, tmp_path):
        write(tmp_path, "docs/discussion/long.md", self.make_doc(201))
        assert codes(run_check(tmp_path)) == {"LINE_LIMIT"}


class TestBannedReferences:
    def test_planned_artifact_reference(self, tmp_path):
        write(tmp_path, "docs/a.md", "see the plan file\n")
        write(tmp_path, "docs/a.md", "details in plans/example.md\n")
        assert "PLANNED_ARTIFACT" in codes(run_check(tmp_path))

    def test_source_file_reference(self, tmp_path):
        write(tmp_path, "docs/a.md", "implemented in useCommandStack.ts\n")
        assert "SOURCE_REFERENCE" in codes(run_check(tmp_path))

    def test_source_path_reference(self, tmp_path):
        write(tmp_path, "docs/a.md", "see web/src/types/canvas.ts\n")
        assert "SOURCE_REFERENCE" in codes(run_check(tmp_path))

    def test_historical_task_marker(self, tmp_path):
        for marker in ("Phase 1", "phase-2", "Slice 3", "Task 4"):
            write(tmp_path, "docs/a.md", f"from {marker} onwards\n")
            assert "TASK_MARKER" in codes(run_check(tmp_path)), marker

    def test_reviewed_alias(self, tmp_path):
        write(tmp_path, "docs/a.md", "per the Kimi review\n")
        assert "REVIEWED_ALIAS" in codes(run_check(tmp_path))

    def test_stage_layer_vocabulary_allowed(self, tmp_path):
        write(
            tmp_path,
            "docs/a.md",
            "The stage layer composite runs a slice index per step.\n",
        )
        assert run_check(tmp_path) == []

    def test_subfolders_are_scanned_for_bans(self, tmp_path):
        for folder in ("plans", "discussion"):
            write(tmp_path, f"docs/{folder}/x.md", "from Phase 1 onwards\n")
            assert "TASK_MARKER" in codes(run_check(tmp_path)), folder

    def test_local_folder_reference(self, tmp_path):
        write(tmp_path, "docs/a.md", "notes in `.local/discussions/x`\n")
        assert codes(run_check(tmp_path)) == {"LOCAL_REFERENCE"}

    def test_local_folder_reference_in_comment(self, tmp_path):
        write(tmp_path, "web/src/a.ts", "// see .local/discussions/x\n")
        assert codes(run_check(tmp_path)) == {"LOCAL_REFERENCE"}

    def test_other_local_paths_allowed(self, tmp_path):
        write(tmp_path, "docs/a.md", "set in settings.local/x or ~/.local/bin\n")
        assert "LOCAL_REFERENCE" not in codes(run_check(tmp_path))


class TestRootsAndRuns:
    def test_non_docs_markdown_links_checked(self, tmp_path):
        write(tmp_path, "README.md", "[x](./docs/requirements.md)\n")
        write(tmp_path, "docs/requirements.md", "# Requirements\n")
        assert run_check(tmp_path) == []

    def test_main_reports_and_exits_nonzero(self, tmp_path, capsys):
        write(tmp_path, "docs/a.md", "[x](./missing.md)\n")
        status = doc_check.main(["--root", str(tmp_path)])
        output = capsys.readouterr().out
        assert status == 1
        assert "MISSING_FILE" in output

    def test_main_reports_success(self, tmp_path, capsys):
        write(tmp_path, "docs/a.md", "# Fine\n")
        assert doc_check.main(["--root", str(tmp_path)]) == 0
        assert "passed" in capsys.readouterr().out
