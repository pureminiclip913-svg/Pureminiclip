# Standalone Dockerfile for deploying the Mithi v1 Edge Python inference worker
FROM python:3.11-slim

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    PIP_NO_CACHE_DIR=1 \
    MITHI_DEVICE=cpu \
    MITHI_MODEL_DIR=/app/model_cache \
    MITHI_WORKER_HOST=0.0.0.0 \
    MITHI_WORKER_PORT=8765

RUN apt-get update && \
    apt-get install -y --no-install-recommends \
      libsndfile1 \
      espeak-ng \
      ca-certificates && \
    rm -rf /var/lib/apt/lists/*

WORKDIR /app

COPY requirements.txt /app/requirements.txt
RUN pip install --upgrade pip && \
    pip install --no-cache-dir --extra-index-url https://download.pytorch.org/whl/cpu -r /app/requirements.txt && \
    (python -m spacy download en_core_web_sm || \
     pip install --no-cache-dir https://github.com/explosion/spacy-models/releases/download/en_core_web_sm-3.8.0/en_core_web_sm-3.8.0-py3-none-any.whl)

# Pre-download and cache Oomni/mithi-v1-edge weights in the container image
RUN python -c "from huggingface_hub import snapshot_download; snapshot_download(repo_id='Oomni/mithi-v1-edge', local_dir='/app/model_cache', ignore_patterns=['onnx/*'])"

COPY app.py /app/app.py

EXPOSE 8765

CMD ["python", "app.py"]
