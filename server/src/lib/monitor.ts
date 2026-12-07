import os from 'node:os';

interface CpuTimes {
  idle: number;
  total: number;
}

function cpuTimes(): CpuTimes {
  let idle = 0;
  let total = 0;
  for (const cpu of os.cpus()) {
    const t = cpu.times;
    idle += t.idle;
    total += t.user + t.nice + t.sys + t.idle + t.irq;
  }
  return { idle, total };
}

/** Uso de CPU (media móvil de ~5 s) y memoria libre. Sin dependencias nativas; funciona en Windows. */
export class SystemMonitor {
  #samples: number[] = [];
  #prev = cpuTimes();
  #timer: NodeJS.Timeout | null = null;

  start() {
    if (this.#timer) return;
    this.#timer = setInterval(() => this.#sample(), 1000);
    this.#timer.unref();
  }

  stop() {
    if (this.#timer) clearInterval(this.#timer);
    this.#timer = null;
  }

  #sample() {
    const cur = cpuTimes();
    const dTotal = cur.total - this.#prev.total;
    const dIdle = cur.idle - this.#prev.idle;
    this.#prev = cur;
    if (dTotal <= 0) return;
    this.#samples.push(100 * (1 - dIdle / dTotal));
    if (this.#samples.length > 5) this.#samples.shift();
  }

  cpuPct(): number {
    if (this.#samples.length === 0) return 0;
    return this.#samples.reduce((a, b) => a + b, 0) / this.#samples.length;
  }

  freeMemMb(): number {
    return os.freemem() / 1048576;
  }

  totalMemMb(): number {
    return os.totalmem() / 1048576;
  }

  snapshot() {
    return {
      cpu_pct: Math.round(this.cpuPct()),
      free_mem_mb: Math.round(this.freeMemMb()),
      total_mem_mb: Math.round(this.totalMemMb()),
      cpus: os.cpus().length,
    };
  }
}
