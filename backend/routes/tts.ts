import { Router } from 'express';
import { generateTTS, streamTTS, createTTSJob, streamTTSJob, streamExistingTTSJob, getTTSJobStatus } from '../controllers/ttsController.js';
import { validateTTSRequest } from '../middleware/validation.js';

const router = Router();

// POST /api/tts - Standard buffered TTS generation
router.post('/', validateTTSRequest, generateTTS);

// POST /api/tts/stream - Chunked streaming TTS synthesis
router.post('/stream', validateTTSRequest, streamTTS);

// POST /api/tts/jobs/stream - Single-connection NDJSON job progress + completion stream (zero polling)
router.post('/jobs/stream', validateTTSRequest, streamTTSJob);

// GET /api/tts/jobs/:jobId/stream - Reconnectable NDJSON stream for an existing job
router.get('/jobs/:jobId/stream', streamExistingTTSJob);

// POST /api/tts/jobs - Asynchronous long-script TTS generation
router.post('/jobs', validateTTSRequest, createTTSJob);

// GET /api/tts/jobs/:jobId - Poll long-script TTS job status
router.get('/jobs/:jobId', getTTSJobStatus);

export default router;
