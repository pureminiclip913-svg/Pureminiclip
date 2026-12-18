# Combined Dockerfile for deploying VOXIA AI (Node.js/Express + Vite + Mithi v1 Edge Python worker)
FROM node:20-bookworm-slim

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    PIP_NO_CACHE_DIR=1 \
    NODE_ENV=production \
    PORT=3000 \
    MITHI_DEVICE=cpu \
    MITHI_MODEL_DIR=/app/mithi_worker/model_cache \
    MITHI_PYTHON_BIN=python3

RUN apt-get update && \
    apt-get install -y --no-install-recommends python3 python3-pip ffmpeg && \
    rm -rf /var/lib/apt/lists/*

WORKDIR /app

# 1. Install Python dependencies and pre-cache Oomni/mithi-v1-edge weights
COPY mithi_worker/requirements.txt /app/mithi_worker/requirements.txt
RUN pip3 install --break-system-packages -r /app/mithi_worker/requirements.txt && \
    PIP_BREAK_SYSTEM_PACKAGES=1 python3 -m spacy download en_core_web_sm && \
    python3 -c "from huggingface_hub import snapshot_download; snapshot_download(repo_id='Oomni/mithi-v1-edge', local_dir='/app/mithi_worker/model_cache', ignore_patterns=['onnx/*'])"

# 2. Install Node dependencies and build production bundle
COPY package.json ./
RUN npm install

COPY . .
RUN npm run build

EXPOSE 3000

CMD ["npm", "start"]
