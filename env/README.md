# VOXIA AI - Environment Keys Directory

This directory provides a safe, git-ignored place to configure your private API keys.

## Supported Keys

### 1. Sarvam AI (`SARVAM_API_KEY`)
- **Purpose**: Powers the 12 expressive Bulbul v3 neural Hindi & Indic voices (Aditya, Shubh, Priya, Ritu, Ishita, Pooja, Simran, Neha, Rohan, Rahul, Dev, Kabir).
- **How to get it**:
  1. Go to [https://www.sarvam.ai/](https://www.sarvam.ai/)
  2. Create an account or sign in to your dashboard.
  3. Navigate to **API Keys** and copy your subscription key.
  4. Paste it into `.env` or `env/keys.env`:
     ```env
     SARVAM_API_KEY=your_sarvam_api_key_here
     ```

### 2. Mithi v1 Edge (`MITHI_WORKER_URL`, `MITHI_WORKER_TOKEN`)
- **Purpose**: Runs the open-source `Oomni/mithi-v1-edge` Hindi & Indic speech model locally in a persistent Python worker (`mithi_worker/app.py`).
- **API Keys Required**: None! Mithi v1 Edge is Apache-2.0 licensed and runs completely free without external TTS keys or credits.
- **Configuration**:
  - Leave `MITHI_WORKER_URL` unset to let Express automatically start and supervise the local Python worker on `127.0.0.1:8765`.
  - If deploying the Python worker as a separate Cloud Run / Docker service, set `MITHI_WORKER_URL` (e.g. `https://your-mithi-worker.run.app`) and `MITHI_WORKER_TOKEN` on both services.

## Security Guarantee
- All `.env*` files and the `env/` directory are listed in `.gitignore`.
- Keys are kept **strictly server-side** and are never exposed to the client browser.
- Any changes made here are detected automatically by VOXIA AI without rebuilding.
