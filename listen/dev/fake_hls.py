"""Servidor HLS en vivo falso: ffmpeg emite un WAV en bucle como HLS (segmentos de 1 s) y un servidor HTTP lo sirve.

    uv run python dev/fake_hls.py [--port 8899] [--audio data/test-audio/es_script.wav]
    → http://127.0.0.1:8899/live/index.m3u8

`pause(seconds)` apaga el HTTP (simula una caída del CDN) para probar reconexiones.
"""

from __future__ import annotations

import argparse
import functools
import shutil
import subprocess
import tempfile
import threading
import time
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]


class _QuietHandler(SimpleHTTPRequestHandler):
    def log_message(self, *args) -> None:
        pass

    def end_headers(self) -> None:
        self.send_header("Cache-Control", "no-cache")
        super().end_headers()


class FakeHls:
    def __init__(self, audio: Path, port: int = 0, segment_s: float = 1.0) -> None:
        self.audio = audio
        self.port = port
        self.segment_s = segment_s
        self.dir = Path(tempfile.mkdtemp(prefix="fake-hls-"))
        (self.dir / "live").mkdir()
        self.ffmpeg: subprocess.Popen | None = None
        self.httpd: ThreadingHTTPServer | None = None

    @property
    def url(self) -> str:
        return f"http://127.0.0.1:{self.port}/live/index.m3u8"

    def start(self, wait_segments: int = 3) -> "FakeHls":
        self.ffmpeg = subprocess.Popen(
            [
                "ffmpeg", "-hide_banner", "-loglevel", "error", "-nostdin",
                "-re", "-stream_loop", "-1", "-i", str(self.audio),
                "-c:a", "aac", "-b:a", "64k", "-ar", "44100",
                "-f", "hls", "-hls_time", str(self.segment_s), "-hls_list_size", "6",
                "-hls_flags", "delete_segments+temp_file+omit_endlist",
                str(self.dir / "live" / "index.m3u8"),
            ],
            stdin=subprocess.DEVNULL,
        )
        self._serve()
        deadline = time.time() + 30
        while time.time() < deadline and len(list((self.dir / "live").glob("*.ts"))) < wait_segments:
            time.sleep(0.2)
        return self

    def _serve(self) -> None:
        handler = functools.partial(_QuietHandler, directory=str(self.dir))
        self.httpd = ThreadingHTTPServer(("127.0.0.1", self.port), handler)
        self.port = self.httpd.server_address[1]
        threading.Thread(target=self.httpd.serve_forever, daemon=True).start()

    def pause(self, seconds: float) -> None:
        """Caída del servidor HTTP durante `seconds` (ffmpeg sigue generando: al volver, el directo avanzó)."""
        assert self.httpd
        self.httpd.shutdown()
        self.httpd.server_close()
        time.sleep(seconds)
        self._serve()

    def stop(self) -> None:
        if self.httpd:
            self.httpd.shutdown()
            self.httpd.server_close()
        if self.ffmpeg:
            self.ffmpeg.terminate()
            try:
                self.ffmpeg.wait(5)
            except subprocess.TimeoutExpired:
                self.ffmpeg.kill()
        shutil.rmtree(self.dir, ignore_errors=True)


if __name__ == "__main__":
    ap = argparse.ArgumentParser()
    ap.add_argument("--port", type=int, default=8899)
    ap.add_argument("--audio", type=Path, default=ROOT / "data" / "test-audio" / "es_script.wav")
    args = ap.parse_args()
    hls = FakeHls(args.audio, args.port).start()
    print(f"HLS en vivo: {hls.url}  (Ctrl+C para salir)", flush=True)
    try:
        while True:
            time.sleep(1)
    except KeyboardInterrupt:
        hls.stop()
