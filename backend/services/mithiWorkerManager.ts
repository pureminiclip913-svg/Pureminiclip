import { ChildProcess, execFile, spawn } from 'child_process';
import crypto from 'crypto';
import net from 'net';
import os from 'os';
import path from 'path';
import fs from 'fs';
import { promisify } from 'util';

const execFileAsync = promisify(execFile);

export interface MithiHealthInfo {
  status: 'ready' | 'loading' | 'initializing' | 'error' | 'unavailable';
  modelLoaded: boolean;
  mode: 'local' | 'external';
  sampleRate: number;
  channels: number;
  voices: string[];
  errorCode?: string | null;
  error?: string | null;
}

function createMithiError(message: string, statusCode: number, code: string): Error & { statusCode: number; code: string } {
  const err: any = new Error(message);
  err.statusCode = statusCode;
  err.code = code;
  return err;
}

function isPortAvailable(port: number, host = '127.0.0.1'): Promise<boolean> {
  return new Promise((resolve) => {
    const server = net.createServer();
    server.once('error', () => resolve(false));
    server.once('listening', () => {
      server.close(() => resolve(true));
    });
    server.listen(port, host);
  });
}

async function findFreePort(preferredPort: number): Promise<number> {
  if (await isPortAvailable(preferredPort)) {
    return preferredPort;
  }
  return await new Promise<number>((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      if (addr && typeof addr === 'object') {
        const freePort = addr.port;
        server.close(() => resolve(freePort));
      } else {
        server.close(() => reject(new Error('Could not allocate loopback port for Mithi worker.')));
      }
    });
  });
}

class MithiWorkerManager {
  private child: ChildProcess | null = null;
  private startPromise: Promise<void> | null = null;
  private workerUrl: string | null = null;
  private workerToken: string = '';
  private isShuttingDown = false;
  private isInstallingDeps = false;
  private depsInstallPromise: Promise<void> | null = null;
  private lastStartError: string | null = null;
  private lastRestartAt = 0;

  private isExternalMode(): boolean {
    const raw = (process.env.MITHI_WORKER_URL || '').trim();
    return raw.length > 0;
  }

  private resolveExternalConfig(): { url: string; token: string } {
    const rawUrl = (process.env.MITHI_WORKER_URL || '').trim().replace(/\/+$/, '');
    let parsed: URL;
    try {
      parsed = new URL(rawUrl);
    } catch {
      throw createMithiError(
        'MITHI_WORKER_URL is invalid. Expected a valid http:// or https:// URL.',
        500,
        'MITHI_WORKER_CONFIG_ERROR'
      );
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      throw createMithiError(
        'MITHI_WORKER_URL must use http:// or https://.',
        500,
        'MITHI_WORKER_CONFIG_ERROR'
      );
    }
    return {
      url: parsed.toString().replace(/\/+$/, ''),
      token: (process.env.MITHI_WORKER_TOKEN || '').trim(),
    };
  }

  public getInternalToken(): string {
    return this.workerToken;
  }

  private getEffectiveMemoryBytes(): number {
    let mem = os.totalmem();
    const cgroupPaths = [
      '/sys/fs/cgroup/memory.max',
      '/sys/fs/cgroup/memory/memory.limit_in_bytes',
    ];
    for (const p of cgroupPaths) {
      try {
        if (!fs.existsSync(p)) continue;
        const raw = fs.readFileSync(p, 'utf8').trim();
        if (!raw || raw === 'max') continue;
        const parsed = Number(raw);
        if (Number.isFinite(parsed) && parsed > 0 && parsed < mem) {
          mem = parsed;
        }
      } catch {
        // ignore unreadable cgroup path
      }
    }
    return mem;
  }

  public startInBackground(): void {
    if (this.isShuttingDown || this.isExternalMode()) return;

    const autoStartEnv = (process.env.MITHI_AUTO_START || '').trim().toLowerCase();
    if (autoStartEnv === 'false' || autoStartEnv === '0' || autoStartEnv === 'no') {
      this.lastStartError = 'Local Mithi worker auto-start is disabled (MITHI_AUTO_START=false). Set MITHI_WORKER_URL to use an external worker.';
      console.info('[MithiWorkerManager] Skipping local worker auto-start (MITHI_AUTO_START=false).');
      return;
    }

    const isRender = Boolean(process.env.RENDER);
    const memMb = Math.round(this.getEffectiveMemoryBytes() / (1024 * 1024));
    if (isRender && autoStartEnv !== 'true' && autoStartEnv !== '1' && memMb < 1536) {
      this.lastStartError = `Local Mithi v1 Edge worker disabled automatically on low-memory Render instance (${memMb} MB RAM). Google and Sarvam voices remain active; upgrade to 2 GB+ RAM or set MITHI_WORKER_URL for live Mithi synthesis.`;
      console.info(`[MithiWorkerManager] ${this.lastStartError}`);
      return;
    }

    this.ensureReady().catch((err) => {
      console.warn('[MithiWorkerManager] Background startup notice:', err?.message || err);
    });
  }

  public async ensureReady(maxWaitMs = 90000, waitForInstall = false): Promise<void> {
    if (this.isExternalMode()) {
      const { url } = this.resolveExternalConfig();
      this.workerUrl = url;
      this.workerToken = (process.env.MITHI_WORKER_TOKEN || '').trim();
      const health = await this.fetchWorkerHealth(5000);
      if (!health.modelLoaded) {
        throw createMithiError(
          health.error || 'External Mithi v1 Edge inference worker is not ready.',
          503,
          health.errorCode || 'MITHI_WORKER_UNAVAILABLE'
        );
      }
      return;
    }

    const autoStartEnv = (process.env.MITHI_AUTO_START || '').trim().toLowerCase();
    if (autoStartEnv === 'false' || autoStartEnv === '0' || autoStartEnv === 'no') {
      throw createMithiError(
        'Local Mithi v1 Edge worker is disabled on this server (MITHI_AUTO_START=false). Set MITHI_WORKER_URL to connect an external worker, or switch to a Google/Sarvam voice.',
        503,
        'MITHI_WORKER_UNAVAILABLE'
      );
    }

    const memMb = Math.round(this.getEffectiveMemoryBytes() / (1024 * 1024));
    if (process.env.RENDER && autoStartEnv !== 'true' && autoStartEnv !== '1' && memMb < 1536) {
      throw createMithiError(
        `Local Mithi v1 Edge worker is disabled on this low-memory Render instance (${memMb} MB RAM) to prevent crashes. Use a Google/Sarvam voice, upgrade to 2 GB+ RAM, or set MITHI_WORKER_URL.`,
        503,
        'MITHI_WORKER_UNAVAILABLE'
      );
    }

    if (this.child && this.workerUrl) {
      const health = await this.fetchWorkerHealth(2500).catch(() => null);
      if (health?.modelLoaded) {
        return;
      }
    }

    if (!this.startPromise) {
      this.startPromise = this.spawnAndWait(maxWaitMs).finally(() => {
        this.startPromise = null;
      });
    }

    if (this.isInstallingDeps && !waitForInstall) {
      throw createMithiError(
        'Mithi v1 Edge is installing first-time Python runtime packages on this server (typically 1–2 minutes after a fresh start). Please try again shortly.',
        503,
        'MITHI_INITIALIZING'
      );
    }

    return this.startPromise;
  }

  private async spawnAndWait(maxWaitMs: number): Promise<void> {
    if (this.isShuttingDown) {
      throw createMithiError('Server is shutting down.', 503, 'MITHI_WORKER_UNAVAILABLE');
    }

    const now = Date.now();
    if (this.child && this.workerUrl) {
      // Already spawned; wait for health
    } else {
      if (now - this.lastRestartAt < 1000) {
        await new Promise((r) => setTimeout(r, 1000));
      }
      this.lastRestartAt = Date.now();

      const workerScript = path.resolve(process.cwd(), 'mithi_worker', 'app.py');
      if (!fs.existsSync(workerScript)) {
        throw createMithiError(
          'Mithi Python worker entrypoint (mithi_worker/app.py) is missing.',
          500,
          'MITHI_WORKER_MISSING'
        );
      }

      const preferredPort = parseInt(process.env.MITHI_WORKER_PORT || '8765', 10) || 8765;
      const port = await findFreePort(preferredPort);
      const envToken = (process.env.MITHI_WORKER_TOKEN || '').trim();
      this.workerToken = envToken || crypto.randomBytes(32).toString('hex');
      this.workerUrl = null;
      this.lastStartError = null;

      const pythonBin = this.resolvePythonBin();
      await this.ensurePythonDependencies(pythonBin);
      const modelDir = this.resolveModelDir();
      this.workerUrl = `http://127.0.0.1:${port}`;

      const parallelWorkers = Math.max(1, Math.min(2, parseInt(process.env.MITHI_PARALLEL_WORKERS || '1', 10) || 1));
      const defaultThreads = parallelWorkers >= 2 ? '1' : String(Math.min(Math.max(1, os.cpus().length), 2));

      const childEnv: NodeJS.ProcessEnv = {
        ...process.env,
        PYTHONUNBUFFERED: '1',
        MALLOC_ARENA_MAX: '2',
        MITHI_WORKER_HOST: '127.0.0.1',
        MITHI_WORKER_PORT: String(port),
        MITHI_WORKER_TOKEN: this.workerToken,
        MITHI_MODEL_DIR: modelDir,
        MITHI_DEVICE: (process.env.MITHI_DEVICE || 'cpu').trim(),
        MITHI_PARALLEL_WORKERS: String(parallelWorkers),
        MITHI_THREADS: (process.env.MITHI_THREADS || defaultThreads).trim(),
        MITHI_DIE_WITH_PARENT: '1',
      };

      console.info(`[MithiWorkerManager] Starting persistent Mithi v1 Edge worker on ${this.workerUrl}...`);

      const child = spawn(pythonBin, [workerScript], {
        cwd: path.resolve(process.cwd(), 'mithi_worker'),
        env: childEnv,
        stdio: ['ignore', 'pipe', 'pipe'],
      });

      this.child = child;

      child.stdout?.on('data', (chunk: Buffer) => {
        const line = chunk.toString('utf8').trim();
        if (line) console.info(`[MithiWorker] ${line}`);
      });

      child.stderr?.on('data', (chunk: Buffer) => {
        const line = chunk.toString('utf8').trim();
        if (!line) return;
        if (line.includes('ERROR') || line.includes('Traceback') || line.includes('Exception')) {
          this.lastStartError = line;
          console.error(`[MithiWorker] ${line}`);
        } else {
          console.info(`[MithiWorker] ${line}`);
        }
      });

      child.on('error', (err) => {
        this.lastStartError = err.message;
        console.error('[MithiWorkerManager] Failed to spawn Mithi Python worker:', err.message);
        if (this.child === child) {
          this.child = null;
        }
      });

      child.on('exit', (code, signal) => {
        console.warn(`[MithiWorkerManager] Mithi Python worker exited (code=${code}, signal=${signal}).`);
        if (this.child === child) {
          this.child = null;
        }
      });
    }

    const deadline = Date.now() + maxWaitMs;
    while (Date.now() < deadline) {
      if (this.isShuttingDown) {
        throw createMithiError('Server is shutting down.', 503, 'MITHI_WORKER_UNAVAILABLE');
      }

      if (!this.child) {
        throw createMithiError(
          this.lastStartError || 'Mithi Python inference worker terminated unexpectedly during startup.',
          503,
          'MITHI_WORKER_CRASHED'
        );
      }

      const health = await this.fetchWorkerHealth(2000).catch(() => null);
      if (health?.modelLoaded) {
        return;
      }
      if (health && health.status === 'error') {
        throw createMithiError(
          health.error || 'Mithi v1 Edge model failed to load.',
          503,
          health.errorCode || 'MITHI_MODEL_LOAD_FAILED'
        );
      }

      await new Promise((r) => setTimeout(r, 400));
    }

    throw createMithiError(
      'Timed out waiting for the Mithi v1 Edge Python inference worker to load model weights.',
      504,
      'MITHI_STARTUP_TIMEOUT'
    );
  }

  private resolvePythonBin(): string {
    const configured = (process.env.MITHI_PYTHON_BIN || '').trim();
    if (configured) {
      const looksLikePath = configured.includes('/') || configured.includes('\\');
      if (!looksLikePath || fs.existsSync(configured)) {
        return configured;
      }
      const fallback = fs.existsSync('/usr/local/bin/python')
        ? '/usr/local/bin/python'
        : fs.existsSync('/usr/bin/python3')
        ? '/usr/bin/python3'
        : 'python3';
      console.warn(`[MithiWorkerManager] Configured MITHI_PYTHON_BIN (${configured}) not found; using ${fallback}.`);
      return fallback;
    }

    if (fs.existsSync('/usr/local/bin/python')) return '/usr/local/bin/python';
    if (fs.existsSync('/usr/bin/python3')) return '/usr/bin/python3';
    return 'python3';
  }

  private resolveModelDir(): string {
    const configured = (process.env.MITHI_MODEL_DIR || '').trim();
    const localCacheDir = path.resolve(process.cwd(), 'mithi_worker', 'model_cache');
    const modelsDir = '/models/mithi-v1-edge';

    if (configured) {
      if (fs.existsSync(path.join(configured, 'run.py'))) {
        return configured;
      }
      if (fs.existsSync(path.join(localCacheDir, 'run.py'))) {
        console.warn(
          `[MithiWorkerManager] Configured MITHI_MODEL_DIR (${configured}) has no weights yet; using cached weights at ${localCacheDir}.`
        );
        return localCacheDir;
      }
      return configured;
    }

    if (fs.existsSync(path.join(modelsDir, 'run.py'))) return modelsDir;
    return localCacheDir;
  }

  private async ensurePythonDependencies(pythonBin: string): Promise<void> {
    const checkScript =
      "import importlib.util, sys; mods=['numpy','soundfile','fastapi','uvicorn','pydantic','torch','transformers','safetensors','sentencepiece','misaki','espeakng_loader','phonemizer','num2words','spacy','en_core_web_sm']; missing=[m for m in mods if importlib.util.find_spec(m) is None]; sys.exit(1 if missing else 0)\nimport torch, en_core_web_sm\nif not hasattr(torch.jit, 'script'): sys.exit(1)\nen_core_web_sm.load()";

    try {
      await execFileAsync(pythonBin, ['-c', checkScript], { timeout: 25000 });
      return;
    } catch {
      // One or more required Python packages are missing or incompatible (e.g., fresh container reset or torch>=2.10)
    }

    if (this.depsInstallPromise) {
      return this.depsInstallPromise;
    }

    if (
      process.env.RENDER &&
      (process.env.MITHI_ALLOW_RUNTIME_INSTALL || '').trim().toLowerCase() !== 'true'
    ) {
      const msg =
        'Mithi Python dependencies are not pre-installed in this Render runtime. Use the Docker deployment or set MITHI_WORKER_URL to enable live Mithi synthesis (Google and Sarvam voices work without it).';
      this.lastStartError = msg;
      throw createMithiError(msg, 503, 'MITHI_WORKER_UNAVAILABLE');
    }

    this.depsInstallPromise = (async () => {
      this.isInstallingDeps = true;
      const requirementsPath = path.resolve(process.cwd(), 'mithi_worker', 'requirements.txt');
      if (!fs.existsSync(requirementsPath)) {
        throw createMithiError(
          'mithi_worker/requirements.txt is missing; cannot install Mithi Python dependencies.',
          500,
          'MITHI_WORKER_MISSING'
        );
      }

      console.info('[MithiWorkerManager] Missing Mithi Python packages detected; installing runtime dependencies...');

      const pipEnv: NodeJS.ProcessEnv = {
        ...process.env,
        PIP_BREAK_SYSTEM_PACKAGES: '1',
      };

      // Ensure pip is installed
      let hasPip = false;
      try {
        await execFileAsync(pythonBin, ['-m', 'pip', '--version'], { timeout: 10000, env: pipEnv });
        hasPip = true;
      } catch {
        hasPip = false;
      }

      if (!hasPip) {
        try {
          await execFileAsync(pythonBin, ['-m', 'ensurepip', '--upgrade'], { timeout: 60000, env: pipEnv });
          hasPip = true;
        } catch {
          const getPipRes = await fetch('https://bootstrap.pypa.io/get-pip.py');
          if (!getPipRes.ok) {
            throw createMithiError(
              'Python pip is unavailable and could not be bootstrapped for Mithi worker.',
              503,
              'MITHI_PYTHON_SETUP_FAILED'
            );
          }
          const getPipPath = path.join(os.tmpdir(), `voxia-get-pip-${process.pid}.py`);
          try {
            const scriptBuf = Buffer.from(await getPipRes.arrayBuffer());
            fs.writeFileSync(getPipPath, scriptBuf);
            await execFileAsync(pythonBin, [getPipPath, '--break-system-packages'], {
              timeout: 120000,
              env: pipEnv,
            });
          } finally {
            try {
              fs.unlinkSync(getPipPath);
            } catch {
              // ignore cleanup errors
            }
          }
        }
      }

      await execFileAsync(
        pythonBin,
        [
          '-m',
          'pip',
          'install',
          '--no-cache-dir',
          '--no-compile',
          '--extra-index-url',
          'https://download.pytorch.org/whl/cpu',
          '-r',
          requirementsPath,
        ],
        { timeout: 300000, maxBuffer: 10 * 1024 * 1024, env: pipEnv }
      );

      try {
        await execFileAsync(
          pythonBin,
          ['-c', "import en_core_web_sm; en_core_web_sm.load()"],
          { timeout: 20000 }
        );
      } catch {
        const wheelUrl =
          'https://github.com/explosion/spacy-models/releases/download/en_core_web_sm-3.8.0/en_core_web_sm-3.8.0-py3-none-any.whl';
        try {
          await execFileAsync(
            pythonBin,
            ['-m', 'pip', 'install', '--no-cache-dir', '--no-compile', wheelUrl],
            { timeout: 180000, maxBuffer: 5 * 1024 * 1024, env: pipEnv }
          );
        } catch {
          await execFileAsync(pythonBin, ['-m', 'spacy', 'download', 'en_core_web_sm', '--no-cache-dir'], {
            timeout: 180000,
            maxBuffer: 5 * 1024 * 1024,
            env: pipEnv,
          });
        }
      }

      console.info('[MithiWorkerManager] Mithi Python dependencies installed successfully.');
    })()
      .catch((err: any) => {
        const msg = err?.message || 'Failed to install Mithi Python dependencies.';
        this.lastStartError = msg;
        if (err?.code && err?.statusCode) {
          throw err;
        }
        throw createMithiError(msg, 503, 'MITHI_PYTHON_SETUP_FAILED');
      })
      .finally(() => {
        this.isInstallingDeps = false;
        this.depsInstallPromise = null;
      });

    return this.depsInstallPromise;
  }

  private async fetchWorkerHealth(timeoutMs = 2500): Promise<MithiHealthInfo> {
    if (!this.workerUrl) {
      return {
        status: 'unavailable',
        modelLoaded: false,
        mode: this.isExternalMode() ? 'external' : 'local',
        sampleRate: 24000,
        channels: 1,
        voices: [],
        errorCode: 'MITHI_WORKER_UNAVAILABLE',
        error: 'Mithi worker URL is not initialized.',
      };
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await fetch(`${this.workerUrl}/health`, {
        method: 'GET',
        signal: controller.signal,
      });
      const data = (await res.json()) as any;
      return {
        status: data?.status || (res.ok ? 'ready' : 'error'),
        modelLoaded: Boolean(data?.modelLoaded),
        mode: this.isExternalMode() ? 'external' : 'local',
        sampleRate: Number(data?.sampleRate || 24000),
        channels: Number(data?.channels || 1),
        voices: Array.isArray(data?.voices) ? data.voices : [],
        errorCode: data?.errorCode || null,
        error: data?.error || null,
      };
    } finally {
      clearTimeout(timer);
    }
  }

  public async getHealth(): Promise<MithiHealthInfo> {
    if (this.isExternalMode()) {
      const { url, token } = this.resolveExternalConfig();
      this.workerUrl = url;
      this.workerToken = token;
    }

    if (this.isInstallingDeps) {
      return {
        status: 'loading',
        modelLoaded: false,
        mode: 'local',
        sampleRate: 24000,
        channels: 1,
        voices: [],
        error: 'Installing Mithi v1 Edge Python runtime dependencies...',
      };
    }

    if (!this.workerUrl) {
      return {
        status: this.lastStartError ? 'error' : 'initializing',
        modelLoaded: false,
        mode: this.isExternalMode() ? 'external' : 'local',
        sampleRate: 24000,
        channels: 1,
        voices: [],
        errorCode: this.lastStartError ? 'MITHI_WORKER_UNAVAILABLE' : null,
        error: this.lastStartError,
      };
    }

    try {
      return await this.fetchWorkerHealth(2000);
    } catch (err: any) {
      return {
        status: 'unavailable',
        modelLoaded: false,
        mode: this.isExternalMode() ? 'external' : 'local',
        sampleRate: 24000,
        channels: 1,
        voices: [],
        errorCode: 'MITHI_WORKER_UNAVAILABLE',
        error: err?.message || 'Unable to reach Mithi inference worker.',
      };
    }
  }

  public async synthesize(
    text: string,
    speaker: string,
    lang = 'hi',
    timeoutMs = 120000,
    waitForInstall = false
  ): Promise<Buffer> {
    await this.ensureReady(waitForInstall ? Math.max(timeoutMs, 360000) : 90000, waitForInstall);

    if (!this.workerUrl) {
      throw createMithiError('Mithi worker URL is unavailable.', 503, 'MITHI_WORKER_UNAVAILABLE');
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);

    try {
      const headers: Record<string, string> = {
        'Content-Type': 'application/json',
        'Accept': 'audio/wav',
      };
      if (this.workerToken) {
        headers['X-Mithi-Worker-Token'] = this.workerToken;
      }

      const response = await fetch(`${this.workerUrl}/synthesize`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          text,
          voice: speaker,
          lang,
        }),
        signal: controller.signal,
      });

      if (!response.ok) {
        let code = 'MITHI_SYNTHESIS_FAILED';
        let message = `Mithi synthesis failed (HTTP ${response.status}).`;
        try {
          const textBody = await response.text();
          const parsed = JSON.parse(textBody);
          code = parsed?.error?.code || parsed?.detail?.code || code;
          message = parsed?.error?.message || parsed?.detail?.message || parsed?.message || message;
        } catch {
          // ignore JSON parse errors
        }
        throw createMithiError(message, response.status >= 400 && response.status < 600 ? response.status : 502, code);
      }

      const arrayBuf = await response.arrayBuffer();
      const wavBuffer = Buffer.from(arrayBuf);

      if (
        wavBuffer.length <= 44 ||
        wavBuffer.toString('ascii', 0, 4) !== 'RIFF' ||
        wavBuffer.toString('ascii', 8, 12) !== 'WAVE'
      ) {
        throw createMithiError(
          'Mithi worker returned an invalid or corrupted WAV audio stream.',
          502,
          'MITHI_CORRUPTED_WAV'
        );
      }

      return wavBuffer;
    } catch (err: any) {
      if (err?.name === 'AbortError') {
        throw createMithiError(
          'Mithi synthesis timed out while generating audio. Please shorten the input text or try again.',
          504,
          'MITHI_TIMEOUT'
        );
      }
      if (err?.code === 'ECONNREFUSED' || err?.cause?.code === 'ECONNREFUSED') {
        throw createMithiError(
          'Mithi v1 Edge Python inference worker is currently unavailable.',
          503,
          'MITHI_WORKER_UNAVAILABLE'
        );
      }
      throw err;
    } finally {
      clearTimeout(timer);
    }
  }

  public stop(): void {
    this.isShuttingDown = true;
    if (this.child) {
      try {
        this.child.kill('SIGTERM');
      } catch {
        // ignore
      }
      this.child = null;
    }
  }
}

export const mithiWorkerManager = new MithiWorkerManager();
