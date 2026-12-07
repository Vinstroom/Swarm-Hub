"""Ingesta: URL → (streamlink | yt-dlp)? → ffmpeg → PCM s16le 16 kHz mono por stdout.

El lector corre en un hilo y **nunca bloquea** a ffmpeg: entrega los bytes a un callback que solo encola.
"""

from __future__ import annotations

import os
import re
import signal
import subprocess
import sys
import threading
import time
from collections import deque
from dataclasses import dataclass
from typing import Callable
from urllib.parse import urlsplit

DIRECT_SCHEMES = ("rtmp", "rtmps", "rtsp", "srt", "udp", "tcp", "file")
OFFLINE_PATTERNS = re.compile(
    r"no playable streams|is offline|this channel is offline|not currently live|no streams found|"
    r"this live event will begin|premieres in|is not live",
    re.IGNORECASE,
)


def is_direct(url: str) -> bool:
    """URLs que ffmpeg lee sin resolver: .m3u8/.mpd, protocolos de streaming y rutas locales."""
    parts = urlsplit(url)
    scheme = parts.scheme.lower()
    if scheme in DIRECT_SCHEMES or (scheme == "" and os.path.exists(url)) or (len(scheme) == 1 and os.path.exists(url)):
        return True  # (la segunda/tercera condición: rutas locales, incluidas las de Windows "C:\...")
    if scheme not in ("http", "https"):
        return False  # p. ej. "hls://…", "dash://…": prefijos de streamlink
    return parts.path.lower().endswith((".m3u8", ".mpd", ".flv", ".ts", ".aac", ".mp3", ".wav"))


def build_commands(url: str, resolver: str) -> list[list[str]]:
    ffmpeg_in = "pipe:0"
    cmds: list[list[str]] = []
    if resolver == "streamlink":
        cmds.append([
            sys.executable, "-m", "streamlink", "--stdout", "--loglevel", "warning",
            "--hls-live-edge", "2", "--stream-segment-threads", "2", "--twitch-low-latency",
            "--retry-open", "1", url, "audio_only,worst,best",
        ])
    elif resolver == "yt-dlp":
        cmds.append([sys.executable, "-m", "yt_dlp", "-q", "--no-warnings", "-f", "bestaudio/best", "-o", "-", url])
    else:
        ffmpeg_in = url

    ffmpeg = ["ffmpeg", "-hide_banner", "-loglevel", "error", "-nostdin"]
    if resolver == "direct":
        if url.lower().startswith(("http://", "https://")):
            ffmpeg += ["-reconnect", "1", "-reconnect_streamed", "1", "-reconnect_delay_max", "2", "-rw_timeout", "10000000"]
        if ".m3u8" in url.lower():
            ffmpeg += ["-live_start_index", "-2"]
    ffmpeg += [
        "-fflags", "nobuffer", "-flags", "low_delay",
        "-i", ffmpeg_in,
        "-vn", "-ac", "1", "-ar", "16000", "-af", "aresample=async=1",
        "-f", "s16le", "pipe:1",
    ]
    cmds.append(ffmpeg)
    return cmds


def kill_tree(proc: subprocess.Popen) -> None:
    if proc.poll() is not None:
        return
    try:
        if sys.platform == "win32":
            subprocess.run(["taskkill", "/PID", str(proc.pid), "/T", "/F"], capture_output=True, timeout=10)
        else:
            os.killpg(os.getpgid(proc.pid), signal.SIGKILL)
    except Exception:
        proc.kill()


@dataclass
class PipelineExit:
    code: int | None
    reason: str
    offline: bool


class IngestPipeline:
    """Lanza la cadena de procesos y lee PCM en un hilo. `on_pcm(bytes)` se llama desde ese hilo."""

    def __init__(self, url: str, resolver: str, on_pcm: Callable[[bytes], None]) -> None:
        self.url = url
        self.resolver = resolver
        self.on_pcm = on_pcm
        self.procs: list[subprocess.Popen] = []
        self.bytes_read = 0
        self.last_data_at = 0.0
        self.started_at = 0.0
        self._stderr: deque[str] = deque(maxlen=30)
        self._threads: list[threading.Thread] = []

    def start(self) -> None:
        cmds = build_commands(self.url, self.resolver)
        flags = subprocess.CREATE_NEW_PROCESS_GROUP if sys.platform == "win32" else 0
        extra = {} if sys.platform == "win32" else {"start_new_session": True}
        prev_stdout = None
        for i, cmd in enumerate(cmds):
            last = i == len(cmds) - 1
            p = subprocess.Popen(
                cmd,
                stdin=prev_stdout if prev_stdout is not None else subprocess.DEVNULL,
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                creationflags=flags,
                **extra,
            )
            if prev_stdout is not None:
                prev_stdout.close()  # el hijo tiene su copia; así EOF se propaga
            prev_stdout = None if last else p.stdout
            self.procs.append(p)
            self._spawn(self._read_stderr, p, os.path.basename(cmd[2] if cmd[0] == sys.executable else cmd[0]))
        self.started_at = time.monotonic()
        self._spawn(self._read_stdout, self.procs[-1])

    def _spawn(self, fn, *args) -> None:
        t = threading.Thread(target=fn, args=args, daemon=True)
        t.start()
        self._threads.append(t)

    def _read_stdout(self, p: subprocess.Popen) -> None:
        assert p.stdout is not None
        while True:
            data = p.stdout.read1(6400) if hasattr(p.stdout, "read1") else p.stdout.read(6400)
            if not data:
                break
            self.bytes_read += len(data)
            self.last_data_at = time.monotonic()
            self.on_pcm(data)

    def _read_stderr(self, p: subprocess.Popen, name: str) -> None:
        assert p.stderr is not None
        for line in iter(p.stderr.readline, b""):
            text = line.decode("utf-8", "replace").strip()
            if text:
                self._stderr.append(f"{name}: {text}")

    def poll(self) -> PipelineExit | None:
        """None si sigue vivo. Si algún proceso terminó, mata el resto y explica por qué."""
        codes = [p.poll() for p in self.procs]
        if all(c is None for c in codes):
            return None
        self.stop()
        return self.exit_info(codes)

    def exit_info(self, codes: list[int | None] | None = None) -> PipelineExit:
        codes = codes if codes is not None else [p.poll() for p in self.procs]
        err = " | ".join(list(self._stderr)[-3:])
        offline = bool(OFFLINE_PATTERNS.search(" ".join(self._stderr)))
        first = next((c for c in codes if c not in (None, 0)), codes[-1] if codes else None)
        reason = err or f"proceso terminó (código {first})"
        return PipelineExit(code=first, reason=reason[:300], offline=offline)

    def stop(self) -> None:
        for p in self.procs:
            kill_tree(p)
        for p in self.procs:
            try:
                p.wait(timeout=5)
            except subprocess.TimeoutExpired:
                pass
