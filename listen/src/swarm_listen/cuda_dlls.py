"""En Windows, CTranslate2 busca cuBLAS/cuDNN en el PATH. Los wheels `nvidia-*-cu12` los dejan en
site-packages/nvidia/*/bin: los registramos antes de importar faster_whisper."""

from __future__ import annotations

import os
import sys
from pathlib import Path

_done = False


def register_cuda_dlls() -> list[str]:
    global _done
    if _done or sys.platform != "win32":
        return []
    _done = True
    added: list[str] = []
    for base in map(Path, sys.path):
        nvidia = base / "nvidia"
        if not nvidia.is_dir():
            continue
        for bin_dir in nvidia.glob("*/bin"):
            if bin_dir.is_dir():
                os.add_dll_directory(str(bin_dir))
                os.environ["PATH"] = str(bin_dir) + os.pathsep + os.environ.get("PATH", "")
                added.append(str(bin_dir))
    return added
