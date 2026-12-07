"""Límite global de respuestas por minuto con reservas (ventana deslizante de 60 s).

Se reserva ANTES de llamar al LLM: así varias decisiones simultáneas no superan el límite. Si al final no se
emite nada (silencio, duplicado, error), la reserva se libera.
"""

from __future__ import annotations

import itertools
from collections import deque
from typing import Callable

WINDOW_S = 60.0


class GlobalLimiter:
    def __init__(self, per_minute: int, clock: Callable[[], float]) -> None:
        self.per_minute = per_minute
        self._clock = clock
        self._emitted: deque[float] = deque()
        self._reserved: dict[int, float] = {}
        self._ids = itertools.count(1)

    def _prune(self) -> None:
        cutoff = self._clock() - WINDOW_S
        while self._emitted and self._emitted[0] <= cutoff:
            self._emitted.popleft()

    def used(self) -> int:
        self._prune()
        return len(self._emitted) + len(self._reserved)

    def headroom_factor(self) -> float:
        """1.0 hasta el 50 % del cupo; luego baja linealmente hasta 0 en el límite (suaviza ráfagas)."""
        if self.per_minute <= 0:
            return 0.0
        frac = self.used() / self.per_minute
        return 1.0 if frac <= 0.5 else max(0.0, (1.0 - frac) / 0.5)

    def try_reserve(self) -> int | None:
        if self.used() >= self.per_minute:
            return None
        rid = next(self._ids)
        self._reserved[rid] = self._clock()
        return rid

    def commit(self, rid: int) -> None:
        if self._reserved.pop(rid, None) is not None:
            self._emitted.append(self._clock())

    def release(self, rid: int) -> None:
        self._reserved.pop(rid, None)

    def next_free_in(self) -> float:
        self._prune()
        if self.used() < self.per_minute or not self._emitted:
            return 0.0
        return max(0.0, self._emitted[0] + WINDOW_S - self._clock())
