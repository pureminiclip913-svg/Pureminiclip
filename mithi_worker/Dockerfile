# Standalone Dockerfile for deploying the Mithi v1 Edge Python inference worker
FROM python:3.11-slim

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    PIP_NO_CACHE_DIR=1 \
    MITHI_DEVICE=cpu \
    MITHI_MODEL_DIR=/app/model_cache \
    MITHI_WORKER_HOST=0.0.0.0 \
    MITHI_WORKER_PORT=8765

WORKDIR /app

COPY requirements.txt /app/requirements.txt
RUN pip install --upgrade pip && \
    pip install -r /app/requirements.txt && \
    python -m spacy download en_core_web_sm

# Pre-download and cache Oomni/mithi-v1-edge weights in the container image
RUN python -c "from huggingface_hub import snapshot_download; snapshot_download(repo_id='Oomni/mithi-v1-edge', local_dir='/app/model_cache', ignore_patterns=['onnx/*'])"

COPY app.py /app/app.py

EXPOSE 8765

CMD ["python", "app.py"]
