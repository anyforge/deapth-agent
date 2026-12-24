"""Resolve DEAPTH_HOME for standalone skill scripts."""
from __future__ import annotations

import os
from pathlib import Path


def get_deapth_home() -> Path:
    """Return the Deapth home directory (default: ``~/.deapth``)."""
    val = os.environ.get("DEAPTH_HOME", "").strip()
    return Path(val) if val else Path.home() / ".deapth"
