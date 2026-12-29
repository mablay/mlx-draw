"""Shared pieces for experiments: the app's recipes, a runner and comparison sheets.

Start a script in `experiments/<name>/scripts/` with these two lines, then import from `lib.app`, `lib.areas`, `lib.runner`
and `lib.sheets`:

    import sys; from pathlib import Path
    sys.path.insert(0, str(Path(__file__).resolve().parents[2]))
"""

import sys
from pathlib import Path

REPO = Path(__file__).resolve().parents[2]
if str(REPO / "backend") not in sys.path:
    sys.path.insert(0, str(REPO / "backend"))
