# Combined Dockerfile for deploying VOXIA AI (Node.js/Express + Vite + Mithi v1 Edge Python worker)
FROM node:22-bookworm-slim

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    PIP_NO_CACHE_DIR=1 \
    PIP_BREAK_SYSTEM_PACKAGES=1 \
    PORT=3000 \
    MITHI_DEVICE=cpu \
    MITHI_MODEL_DIR=/app/mithi_worker/model_cache \
    MITHI_PYTHON_BIN=python3

RUN apt-get update && \
    apt-get install -y --no-install-recommends \
      python3 \
      python3-pip \
      ffmpeg \
      libsndfile1 \
      espeak-ng \
      ca-certificates && \
    rm -rf /var/lib/apt/lists/*

WORKDIR /app

# 1. Install Python dependencies and pre-cache Oomni/mithi-v1-edge weights
COPY mithi_worker/requirements.txt /app/mithi_worker/requirements.txt
RUN pip3 install --no-cache-dir --extra-index-url https://download.pytorch.org/whl/cpu -r /app/mithi_worker/requirements.txt && \
    (python3 -m spacy download en_core_web_sm || \
     pip3 install --no-cache-dir https://github.com/explosion/spacy-models/releases/download/en_core_web_sm-3.8.0/en_core_web_sm-3.8.0-py3-none-any.whl) && \
    python3 -c "from huggingface_hub import snapshot_download; snapshot_download(repo_id='Oomni/mithi-v1-edge', local_dir='/app/mithi_worker/model_cache', ignore_patterns=['onnx/*'])"

# 2. Install ALL Node dependencies (including devDependencies needed by vite/esbuild) before setting NODE_ENV=production
COPY package.json ./
RUN npm install --include=dev

COPY . .
RUN npm run build

ENV NODE_ENV=production

EXPOSE 3000

CMD ["npm", "start"]
