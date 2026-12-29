"""Documentation and reference checks.

Dependency-light (stdlib only) checker that validates cross references the
repository makes to its durable documentation:

- Local inline Markdown links: relative targets must exist, must not escape
  the repository root, and their optional fragment must match a heading slug
  (GitHub style) or an explicit ``id=`` anchor in the target document.
- Comment references in TypeScript, Vue, and Python source: the reference
  marker points at a repository-root-relative Markdown path with an optional
  validated fragment. Legacy document-name-plus-section shorthand in source
  comments is rejected, as are untagged Markdown path mentions in comments.
- Line budget: documents under docs/ are limited to 200 lines.
- Banned references in documents under docs/: planned artifacts, the
  git-ignored folder for local plans, direct source-file references,
  historical task markers, and reviewed-alias names.
- Source comments must not reference the folder for local plans either.

Run directly or through the root ``docs:check`` script. The scanner ignores
dot directories, dependencies, build output, generated run artifacts, and
vendored code.
"""

from __future__ import annotations

import argparse
import posixpath
import re
import sys
from dataclasses import dataclass
from pathlib import Path, PurePosixPath

MAX_DOC_LINES = 200

# Directories that never contain scanned content: VCS state, dependencies,
# editor/agent state, build or generated output, and vendored upstream code.
EXCLUDED_DIR_NAMES = {
    ".git",
    ".github",
    ".venv",
    ".pytest_cache",
    ".ruff_cache",
    ".vscode",
    "__pycache__",
    "node_modules",
    "dist",
    "coverage",
    "playwright-report",
    "test-results",
    "mlx_vendor",
    "runs",
}

# Experiments are local and untracked, except these shared folders.
EXPERIMENTS_DIR = "experiments"
SHARED_EXPERIMENT_DIRS = {"lib"}

SOURCE_SUFFIXES = {".py", ".ts", ".tsx", ".vue"}
MARKDOWN_SUFFIXES = {".md"}

DOC_MARKER = "@doc"
SECTION_SYMBOL = "\u00a7"

_INLINE_LINK_RE = re.compile(r"\[[^\]\n]*\]\(([^)\n]+)\)")
_HEADING_RE = re.compile(r"^(#{1,6})\s+(.*?)\s*#*\s*$")
_EXPLICIT_ID_RE = re.compile(r"<[^>]*\bid=[\"']([^\"']+)[\"']", re.IGNORECASE)
_DOC_REF_RE = re.compile(re.escape(DOC_MARKER) + r"\s+([^\s`'\"]+)")
_MD_FILE_MENTION_RE = re.compile(r"[\w./-]+\.(?:md|MD)\b")
_SCHEME_RE = re.compile(r"^[a-zA-Z][a-zA-Z0-9+.-]*:")

_REPLACED_IN_SLUG_RE = re.compile(r"[^\w\- ]+")
_SLUG_SPACES_RE = re.compile(r"\s")

_PLANNED_REF_RE = re.compile(r"\bdocs/plans\b|\bplans/")
_LOCAL_REF_RE = re.compile(r"(?<![\w.-])(?<!~/)\.local/")
_SOURCE_REF_RE = re.compile(
    r"\b(?:web/)?src/[\w./-]+"  # frontend source paths
    r"|(?<!docs/)\bbackend/[\w./-]+"  # backend source paths, not doc links
    r"|\bmlxdraw_backend[\w./-]*"  # backend package paths
    r"|\b[\w-]+\.(?:ts|tsx|vue|py)\b"  # individual source file names
)
_TASK_MARKER_RE = re.compile(
    r"\bphase[\s-]*\d+\b|\bslice\s+\d+\b|\btask\s+\d+\b", re.IGNORECASE
)
_REVIEWED_ALIAS_RE = re.compile(r"\bkimi\b", re.IGNORECASE)

_TARGET_TRAILING_PUNCTUATION = ".,;:)]"


@dataclass(frozen=True)
class Issue:
    """One reported check failure, located inside the repository."""

    file: str
    line: int
    code: str
    message: str


@dataclass
class _Comment:
    file: str
    line: int
    text: str


def _is_excluded_dir(root: Path, directory: Path) -> bool:
    name = directory.name
    if directory.parent == root / EXPERIMENTS_DIR and name not in SHARED_EXPERIMENT_DIRS:
        return True
    return name in EXCLUDED_DIR_NAMES or name.startswith(".")


def discover(root: Path) -> tuple[list[Path], list[Path]]:
    """Collect Markdown and source files under root, minus exclusions."""
    markdown_files: list[Path] = []
    source_files: list[Path] = []
    stack = [root]
    while stack:
        current = stack.pop()
        for entry in sorted(current.iterdir()):
            if entry.is_dir():
                if not _is_excluded_dir(root, entry):
                    stack.append(entry)
                continue
            suffix = entry.suffix.lower()
            if suffix in MARKDOWN_SUFFIXES:
                markdown_files.append(entry)
            elif suffix in SOURCE_SUFFIXES:
                source_files.append(entry)
    return markdown_files, source_files


def github_slug(text: str) -> str:
    """Slugify heading text the way GitHub renders anchors."""
    stripped = _REPLACED_IN_SLUG_RE.sub("", text.strip().lower())
    return _SLUG_SPACES_RE.sub("-", stripped)


def collect_anchors(markdown_text: str) -> dict[str, int]:
    """Map fragments to first line numbers: heading slugs plus explicit ids."""
    anchors: dict[str, int] = {}
    slug_counts: dict[str, int] = {}
    for line_number, line in enumerate(markdown_text.splitlines(), 1):
        heading = _HEADING_RE.match(line)
        if heading:
            base = github_slug(heading.group(2))
            if base:
                count = slug_counts.get(base, 0)
                slug_counts[base] = count + 1
                fragment = base if count == 0 else f"{base}-{count}"
                anchors.setdefault(fragment, line_number)
        for match in _EXPLICIT_ID_RE.finditer(line):
            anchors.setdefault(match.group(1), line_number)
    return anchors


def _rel_path(root: Path, path: Path) -> str:
    return path.relative_to(root).as_posix()


def _report_missing_anchor(
    root: Path,
    target: Path,
    fragment: str,
    file: str,
    line: int,
    issues: list[Issue],
) -> None:
    issues.append(
        Issue(
            file=file,
            line=line,
            code="MISSING_ANCHOR",
            message=(
                f"fragment #{fragment} does not match any heading or explicit "
                f"anchor in {_rel_path(root, target)}"
            ),
        )
    )


def _validate_fragment(
    root: Path,
    target: Path,
    fragment: str,
    file: str,
    line: int,
    issues: list[Issue],
) -> None:
    anchors = collect_anchors(target.read_text(encoding="utf-8"))
    if fragment not in anchors:
        _report_missing_anchor(root, target, fragment, file, line, issues)


def _validate_link_target(
    root: Path,
    referring_doc: Path,
    raw_url: str,
    line: int,
    issues: list[Issue],
) -> None:
    """Validate one inline Markdown link against the repository."""
    if _SCHEME_RE.match(raw_url):
        return
    path_part, _, fragment = raw_url.partition("#")
    fragment = fragment.strip()
    if path_part == "":
        target = referring_doc
    else:
        base_dir = _rel_path(root, referring_doc.parent)
        joined = posixpath.normpath(posixpath.join(base_dir, path_part))
        candidate = PurePosixPath(joined)
        if candidate.is_absolute() or joined.startswith(".."):
            issues.append(
                Issue(
                    file=_rel_path(root, referring_doc),
                    line=line,
                    code="REPO_ESCAPE",
                    message=f"link target escapes the repository: {raw_url}",
                )
            )
            return
        target = root / joined
    if not target.exists():
        issues.append(
            Issue(
                file=_rel_path(root, referring_doc),
                line=line,
                code="MISSING_FILE",
                message=f"link target does not exist: {raw_url}",
            )
        )
        return
    if fragment and target.suffix.lower() in MARKDOWN_SUFFIXES:
        _validate_fragment(
            root, target, fragment, _rel_path(root, referring_doc), line, issues
        )


def scan_markdown(root: Path, markdown_files: list[Path]) -> list[Issue]:
    """Validate links, the line budget, and banned references in Markdown."""
    issues: list[Issue] = []
    for path in markdown_files:
        rel = _rel_path(root, path)
        text = path.read_text(encoding="utf-8")
        lines = text.splitlines()
        for match in _INLINE_LINK_RE.finditer(text):
            line = _line_of(text, match.start())
            _validate_link_target(
                root, path, match.group(1).strip(), line, issues
            )
        parts = PurePosixPath(rel).parts
        under_docs = parts[0] == "docs" if parts else False
        if under_docs:
            if len(lines) > MAX_DOC_LINES:
                issues.append(
                    Issue(
                        file=rel,
                        line=MAX_DOC_LINES + 1,
                        code="LINE_LIMIT",
                        message=(
                            f"document has {len(lines)} lines; the limit is "
                            f"{MAX_DOC_LINES}"
                        ),
                    )
                )
            issues.extend(_banned_references(rel, lines))
    return issues


def _banned_references(rel: str, lines: list[str]) -> list[Issue]:
    issues: list[Issue] = []
    for line_number, line in enumerate(lines, 1):
        for code, pattern in (
            ("PLANNED_ARTIFACT", _PLANNED_REF_RE),
            ("LOCAL_REFERENCE", _LOCAL_REF_RE),
            ("SOURCE_REFERENCE", _SOURCE_REF_RE),
            ("TASK_MARKER", _TASK_MARKER_RE),
            ("REVIEWED_ALIAS", _REVIEWED_ALIAS_RE),
        ):
            match = pattern.search(line)
            if match and not (
                code == "SOURCE_REFERENCE" and match.group(0).endswith(".md")
            ):
                issues.append(
                    Issue(
                        file=rel,
                        line=line_number,
                        code=code,
                        message=(
                            f"banned reference in a current contract: "
                            f"{match.group(0)!r}"
                        ),
                    )
                )
    return issues


def _extract_python_comments(text: str) -> list[tuple[int, str]]:
    """Return (line, text) for hash comments and triple-quoted strings."""
    comments: list[tuple[int, str]] = []
    index = 0
    length = len(text)
    while index < length:
        char = text[index]
        if char == "\n":
            index += 1
            continue
        if char == "#":
            end = text.find("\n", index)
            if end == -1:
                end = length
            comments.append((_line_of(text, index), text[index + 1 : end]))
            index = end
            continue
        if char in "\"'":
            quote = char
            if text.startswith(quote * 3, index):
                end = text.find(quote * 3, index + 3)
                end = length if end == -1 else end + 3
                comments.append((_line_of(text, index), text[index:end]))
                index = end
                continue
            index += 1
            while index < length and text[index] != quote:
                index += 2 if text[index] == "\\" else 1
            index += 1
            continue
        index += 1
    return comments


def _extract_script_comments(text: str) -> list[tuple[int, str]]:
    """Return (line, text) for line and block comments in JS/TS-like code."""
    comments: list[tuple[int, str]] = []
    index = 0
    length = len(text)
    mode = "code"
    quote = ""
    while index < length:
        char = text[index]
        if mode == "line":
            if char == "\n":
                mode = "code"
                index += 1
            else:
                comments[-1] = (comments[-1][0], comments[-1][1] + char)
                index += 1
            continue
        if mode == "block":
            if text.startswith("*/", index):
                mode = "code"
                index += 2
                continue
            if char == "\n":
                comments[-1] = (comments[-1][0], comments[-1][1] + "\n")
            else:
                comments[-1] = (comments[-1][0], comments[-1][1] + char)
            index += 1
            continue
        if mode == "string":
            if char == "\\":
                index += 2
                continue
            if char == quote:
                mode = "code"
            index += 1
            continue
        if char == "\n":
            index += 1
            continue
        if char in "\"'`":
            mode = "string"
            quote = char
            index += 1
            continue
        if text.startswith("//", index):
            mode = "line"
            comments.append((_line_of(text, index), ""))
            index += 2
            continue
        if text.startswith("/*", index):
            mode = "block"
            comments.append((_line_of(text, index), ""))
            index += 2
            continue
        index += 1
    return comments


def _extract_vue_comments(text: str) -> list[tuple[int, str]]:
    """Return (line, text) for HTML comments plus script block comments."""
    comments: list[tuple[int, str]] = []
    remaining = text
    offset = 0
    while remaining:
        start = remaining.find("<!--")
        if start == -1:
            break
        begin = offset + start
        end = remaining.find("-->", start)
        if end == -1:
            body = remaining[start + 4 :]
            comments.append((_line_of(text, begin), body))
            break
        stop = offset + end
        body = text[begin + 4 : stop]
        comments.append((_line_of(text, begin), body))
        offset = stop + 3
        remaining = text[offset:]
    script_start = text.find("<script")
    if script_start != -1:
        script_end = text.find("</script>", script_start)
        if script_end == -1:
            script_end = len(text)
        comments.extend(_extract_script_comments(text[script_start:script_end]))
    return comments


def _line_of(text: str, offset: int) -> int:
    return text.count("\n", 0, offset) + 1


_COMMENT_EXTRACTORS = {
    ".py": _extract_python_comments,
    ".ts": _extract_script_comments,
    ".tsx": _extract_script_comments,
    ".vue": _extract_vue_comments,
}


def scan_source(root: Path, source_files: list[Path]) -> list[Issue]:
    """Validate comment references and legacy shorthand in source files."""
    issues: list[Issue] = []
    for path in source_files:
        rel = _rel_path(root, path)
        text = path.read_text(encoding="utf-8")
        comments = [
            _Comment(rel, line, body)
            for line, body in _COMMENT_EXTRACTORS[path.suffix.lower()](text)
        ]
        for comment in comments:
            issues.extend(_scan_comment(root, comment))
    return issues


def _scan_comment(root: Path, comment: _Comment) -> list[Issue]:
    issues: list[Issue] = []
    body = comment.text
    if SECTION_SYMBOL in body:
        issues.append(
            Issue(
                file=comment.file,
                line=comment.line,
                code="LEGACY_SECTION_REF",
                message=(
                    "legacy document-name-plus-section shorthand in a source "
                    "comment; use the reference marker instead"
                ),
            )
        )
    if _LOCAL_REF_RE.search(body):
        issues.append(
            Issue(
                file=comment.file,
                line=comment.line,
                code="LOCAL_REFERENCE",
                message="source comment references the local .local/ folder",
            )
        )
    untagged = _DOC_REF_RE.sub(" ", body)
    for match in _MD_FILE_MENTION_RE.finditer(untagged):
        issues.append(
            Issue(
                file=comment.file,
                line=comment.line,
                code="UNTAGGED_DOC_REF",
                message=(
                    "Markdown file mentioned without a reference marker: "
                    f"{match.group(0)!r}"
                ),
            )
        )
    for match in _DOC_REF_RE.finditer(body):
        target_raw = match.group(1)
        target_raw = target_raw.rstrip(_TARGET_TRAILING_PUNCTUATION)
        target_path, _, fragment = target_raw.partition("#")
        fragment = fragment.strip()
        target = root / target_path
        if not target.resolve().is_relative_to(root):
            issues.append(
                Issue(
                    file=comment.file,
                    line=comment.line,
                    code="REPO_ESCAPE",
                    message=(
                        f"reference target escapes the repository: {target_raw}"
                    ),
                )
            )
            continue
        if not target.is_file() or target.suffix.lower() not in MARKDOWN_SUFFIXES:
            issues.append(
                Issue(
                    file=comment.file,
                    line=comment.line,
                    code="MISSING_FILE",
                    message=(
                        f"reference target is not a Markdown document: "
                        f"{target_raw}"
                    ),
                )
            )
            continue
        if fragment:
            _validate_fragment(
                root, target, fragment, comment.file, comment.line, issues
            )
    return issues


def check(root: Path) -> list[Issue]:
    """Run every check over the repository rooted at root."""
    markdown_files, source_files = discover(root)
    issues = scan_markdown(root, markdown_files)
    issues.extend(scan_source(root, source_files))
    return issues


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Documentation and reference checks.")
    parser.add_argument(
        "--root",
        type=Path,
        default=Path(__file__).resolve().parents[2],
        help="repository root (default: the enclosing repository)",
    )
    args = parser.parse_args(argv)
    issues = check(args.root.resolve())
    for issue in sorted(issues, key=lambda item: (item.file, item.line, item.code)):
        print(f"{issue.file}:{issue.line}: [{issue.code}] {issue.message}")
    if issues:
        print(f"documentation check failed with {len(issues)} issue(s)")
        return 1
    print("documentation check passed")
    return 0


if __name__ == "__main__":
    sys.exit(main())
