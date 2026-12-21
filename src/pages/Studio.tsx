import React, { useState, useEffect, useRef } from 'react';
import {
  Sparkles,
  RotateCw,
  SlidersHorizontal,
  Layers,
  FileText,
  AlertCircle,
  Radio,
  Bookmark,
  Check,
  Key,
} from 'lucide-react';
import {
  Voice,
  VoiceSettings,
  Generation,
  Project,
  ToastNotification,
} from '../types';
import { TextEditor } from '../components/TextEditor';
import { VoiceSelector } from '../components/VoiceSelector';
import { SettingsPanel, AVAILABLE_MODELS } from '../components/SettingsPanel';
import { GenerationButton, GenerationStatus, GenerationProgress } from '../components/GenerationButton';
import { AudioPlayer } from '../components/AudioPlayer';
import { api } from '../services/api';

interface StudioProps {
  voices: Voice[];
  selectedVoiceId: string;
  onSelectVoice: (id: string) => void;
  activeProject: Project | null;
  onSaveProject: (text: string, voiceId: string, settings: VoiceSettings) => void;
  onGenerationComplete: (gen: Generation) => void;
  addToast: (toast: Omit<ToastNotification, 'id'>) => void;
  onOpenSarvamModal?: () => void;
}

const DEFAULT_SETTINGS: VoiceSettings = {
  stability: 0.5,
  similarity_boost: 0.75,
  style: 0.0,
  use_speaker_boost: true,
  speed: 1.0,
};

export const Studio: React.FC<StudioProps> = ({
  voices,
  selectedVoiceId,
  onSelectVoice,
  activeProject,
  onSaveProject,
  onGenerationComplete,
  addToast,
  onOpenSarvamModal,
}) => {
  const [text, setText] = useState<string>(() => {
    if (activeProject?.text) return activeProject.text;
    try {
      const savedDraft = localStorage.getItem('voxia_draft_text');
      if (savedDraft !== null) return savedDraft;
    } catch {
      // ignore storage errors
    }
    return 'In the quiet moments before dawn, the world holds its breath. VOXIA AI brings depth and warmth to every spoken syllable, turning narrative concepts into auditory experiences that resonate.';
  });
  const [selectedModel, setSelectedModel] = useState<string>(
    activeProject?.modelId === 'google_neural_tts' ||
      activeProject?.modelId === 'bulbul:v3' ||
      activeProject?.modelId === 'mithi_v1_edge'
      ? activeProject.modelId
      : selectedVoiceId.startsWith('google-')
      ? 'google_neural_tts'
      : selectedVoiceId.startsWith('mithi-hi-')
      ? 'mithi_v1_edge'
      : 'bulbul:v3'
  );
  const [settings, setSettings] = useState<VoiceSettings>(
    activeProject?.settings || DEFAULT_SETTINGS
  );
  const [outputFormat, setOutputFormat] = useState<string>(
    selectedVoiceId.startsWith('mithi-hi-') ? 'wav_24000_16' : 'mp3_44100_128'
  );
  const [isStreamMode, setIsStreamMode] = useState<boolean>(false);
  const [generationStatus, setGenerationStatus] = useState<GenerationStatus>('idle');
  const [generationProgress, setGenerationProgress] = useState<GenerationProgress | null>(null);
  const [activeAudioUrl, setActiveAudioUrl] = useState<string | null>(null);
  const [lastGeneration, setLastGeneration] = useState<Generation | null>(null);
  const [showMobileSettings, setShowMobileSettings] = useState<boolean>(false);
  const isSubmittingRef = useRef<boolean>(false);

  // Persist draft text so accidental reloads never erase user input
  useEffect(() => {
    if (activeProject) return;
    try {
      localStorage.setItem('voxia_draft_text', text);
    } catch {
      // ignore storage errors
    }
  }, [text, activeProject]);

  // Sync if project changes
  useEffect(() => {
    if (activeProject) {
      setText(activeProject.text);
      if (activeProject.voiceId) onSelectVoice(activeProject.voiceId);
      if (
        activeProject.modelId === 'google_neural_tts' ||
        activeProject.modelId === 'bulbul:v3' ||
        activeProject.modelId === 'mithi_v1_edge'
      ) {
        setSelectedModel(activeProject.modelId);
      }
      if (activeProject.settings) setSettings(activeProject.settings);
    }
  }, [activeProject]);

  // Keep active model and native format synced with selected voice provider
  useEffect(() => {
    if (selectedVoiceId.startsWith('google-')) {
      setSelectedModel('google_neural_tts');
      setOutputFormat((prev) => (prev === 'wav_24000_16' ? 'mp3_44100_128' : prev));
    } else if (selectedVoiceId.startsWith('mithi-hi-')) {
      setSelectedModel('mithi_v1_edge');
      setOutputFormat('wav_24000_16');
    } else if (selectedVoiceId.startsWith('sarvam-')) {
      setSelectedModel('bulbul:v3');
      setOutputFormat((prev) => (prev === 'wav_24000_16' ? 'mp3_44100_128' : prev));
    }
  }, [selectedVoiceId]);

  const selectedVoice = voices.find((v) => v.voice_id === selectedVoiceId) || voices[0];

  const handleGenerate = async (useStreaming: boolean) => {
    if (isSubmittingRef.current) return;
    const trimmed = text.trim();
    if (!trimmed) {
      addToast({
        type: 'error',
        title: 'Empty Script',
        message: 'Please enter text into the editor before generating speech.',
      });
      return;
    }

    isSubmittingRef.current = true;

    const chunkUnit = selectedVoiceId.startsWith('sarvam-')
      ? 2400
      : selectedVoiceId.startsWith('mithi-hi-')
      ? 500
      : 185;
    const estimatedBatches = Math.max(1, Math.ceil(trimmed.length / chunkUnit));

    try {
      if (useStreaming) {
      // Real-time chunked streaming
      setGenerationStatus('streaming');
      setGenerationProgress(estimatedBatches > 1 ? { percent: 0, completedChunks: 0, totalChunks: estimatedBatches } : null);
      if (trimmed.length > 2000) {
        addToast({
          type: 'info',
          title: 'Streaming Long Script',
          message: `Generating ${trimmed.length.toLocaleString()} characters in ${estimatedBatches} seamless batches using voice "${selectedVoice?.name || 'Selected Voice'}".`,
        });
      } else {
        addToast({
          type: 'info',
          title: 'Streaming Synthesis',
          message: `Receiving real-time audio chunks for "${selectedVoice?.name || 'Selected Voice'}"...`,
        });
      }

      await api.streamTTS(
        {
          text: trimmed,
          voiceId: selectedVoiceId,
          modelId: selectedModel,
          stability: settings.stability,
          similarity: settings.similarity_boost,
          style: settings.style,
          speed: settings.speed,
          outputFormat,
          projectId: activeProject?.id,
        },
        (_chunk, _totalBytes) => {
          // Streaming chunk received
        },
        (_audioBlob, audioUrl, meta) => {
          setActiveAudioUrl(audioUrl);
          setGenerationStatus('ready');
          setGenerationProgress(null);

          const today = new Date().toISOString().split('T')[0];
          const isMithi = selectedVoiceId.startsWith('mithi-hi-');
          const ext = meta?.format || (isMithi || outputFormat.startsWith('wav') ? 'wav' : 'mp3');
          const newGen: Generation = {
            id: meta?.generationId || `stream_${Date.now()}`,
            text: trimmed,
            voiceId: selectedVoiceId,
            voiceName: meta?.voiceName || selectedVoice?.name || 'AI Voice',
            modelId: meta?.modelId || selectedModel,
            audioUrl,
            audioFileName: meta?.downloadFilename || `voxia-tts-${today}.${ext}`,
            format: ext,
            characterCount: meta?.characterCount || trimmed.length,
            wordCount: meta?.wordCount || trimmed.split(/\s+/).length,
            durationSeconds: meta?.durationSeconds || Math.max(1, Math.round((trimmed.split(/\s+/).length / 140) * 60)),
            createdAt: new Date().toISOString(),
            status: 'completed',
            settings,
            projectId: activeProject?.id,
            isFallback: meta?.isFallback,
            fallbackReason: meta?.fallbackReason,
          };

          setLastGeneration(newGen);
          onGenerationComplete(newGen);

          if (meta?.isFallback) {
            addToast({
              type: 'warning',
              title: 'Neural Fallback Active',
              message: meta.fallbackReason || 'Audio generated via Neural Studio fallback engine.',
            });
          } else {
            addToast({
              type: 'success',
              title: 'Stream Ready',
              message: `Stream completed (${trimmed.length.toLocaleString()} characters synthesized using ${selectedVoice?.name}).`,
            });
          }
        },
        (err) => {
          setGenerationStatus('error');
          setGenerationProgress(null);
          console.error('Streaming error:', err);
          addToast({
            type: 'error',
            title: 'Streaming Synthesis Failed',
            message: err.message || `Failed to stream speech with voice "${selectedVoice?.name || selectedVoiceId}".`,
          });
        },
        (progressInfo) => {
          setGenerationProgress(progressInfo);
        }
      );
    } else {
      // Standard buffered generation
      setGenerationStatus('generating');
      setGenerationProgress(estimatedBatches > 1 ? { percent: 0, completedChunks: 0, totalChunks: estimatedBatches } : null);
      if (trimmed.length > 2000) {
        addToast({
          type: 'info',
          title: 'Processing Long Script',
          message: `Script contains ${trimmed.length.toLocaleString()} characters. Synthesizing ${estimatedBatches} seamless batches with voice "${selectedVoice?.name || 'Selected Voice'}"...`,
        });
      }

      try {
        const gen = await api.generateTTS(
          {
            text: trimmed,
            voiceId: selectedVoiceId,
            modelId: selectedModel,
            stability: settings.stability,
            similarity: settings.similarity_boost,
            style: settings.style,
            speed: settings.speed,
            outputFormat,
            projectId: activeProject?.id,
          },
          (progressInfo) => {
            setGenerationProgress(progressInfo);
          }
        );

        setActiveAudioUrl(gen.audioUrl);
        setLastGeneration(gen);
        setGenerationStatus('ready');
        setGenerationProgress(null);
        onGenerationComplete(gen);

        if (gen.isFallback) {
          addToast({
            type: 'warning',
            title: 'Neural Fallback Active',
            message: gen.fallbackReason || 'Audio generated via Neural Studio fallback engine.',
          });
        } else {
          const isSarvam = selectedVoiceId.startsWith('sarvam-');
          const isMithi = selectedVoiceId.startsWith('mithi-hi-');
          addToast({
            type: 'success',
            title: 'Audio Generated',
            message: isMithi
              ? `Voice "${gen.voiceName}" synthesized locally via Mithi v1 Edge (24 kHz WAV, no credits used).`
              : isSarvam
              ? `Voice "${gen.voiceName}" synthesized successfully with Sarvam Bulbul v3 (${gen.characterCount.toLocaleString()} chars).`
              : `Voice "${gen.voiceName}" synthesized successfully (${gen.characterCount.toLocaleString()} characters).`,
          });
        }
      } catch (err: any) {
        setGenerationStatus('error');
        setGenerationProgress(null);
        addToast({
          type: 'error',
          title: 'Generation Failed',
          message: err.message || `Failed to synthesize speech with selected voice "${selectedVoice?.name || selectedVoiceId}".`,
        });
      }
    }
    } finally {
      isSubmittingRef.current = false;
    }
  };

  const handleRegenerate = () => {
    handleGenerate(isStreamMode);
  };

  const handleSaveCurrentProject = () => {
    onSaveProject(text, selectedVoiceId, settings);
    addToast({
      type: 'success',
      title: 'Project Saved',
      message: 'Script, voice selection, and acoustic parameters saved.',
    });
  };

  return (
    <div className="flex-1 min-h-screen bg-[#07090e] p-4 lg:p-8 flex flex-col">
      {/* Studio Header Bar */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 pb-6 border-b border-slate-800/80">
        <div>
          <div className="flex items-center gap-2.5">
            <h1 className="text-xl lg:text-2xl font-extrabold text-white tracking-tight">
              Voice Studio
            </h1>
            {activeProject && (
              <span className="px-2.5 py-0.5 rounded-full text-xs font-semibold bg-cyan-500/15 text-cyan-300 border border-cyan-500/30">
                {activeProject.name}
              </span>
            )}
          </div>
          <p className="text-xs text-slate-400 mt-1">
            Generate lifelike conversational audio and voiceovers powered by Sarvam AI, Mithi v1 Edge & Google Neural models.
          </p>
        </div>

        {/* Header Action Buttons */}
        <div className="flex flex-wrap items-center gap-2.5">

          {onOpenSarvamModal && (
            <button
              id="btn-studio-sarvam-key"
              type="button"
              onClick={onOpenSarvamModal}
              className="flex items-center gap-1.5 px-3.5 py-2 rounded-xl text-xs font-semibold bg-orange-500/10 border border-orange-500/30 text-orange-300 hover:bg-orange-500/20 hover:border-orange-500/50 transition-all"
            >
              <Key className="w-3.5 h-3.5 text-orange-400" />
              <span>Sarvam Key</span>
            </button>
          )}

          <button
            id="btn-save-project"
            type="button"
            onClick={handleSaveCurrentProject}
            className="flex items-center gap-1.5 px-3.5 py-2 rounded-xl text-xs font-semibold bg-slate-900 border border-slate-800 text-slate-200 hover:border-slate-700 hover:text-white transition-all"
          >
            <Bookmark className="w-3.5 h-3.5 text-cyan-400" />
            <span>Save Project</span>
          </button>

          <button
            id="btn-toggle-mobile-settings"
            type="button"
            onClick={() => setShowMobileSettings(!showMobileSettings)}
            className="xl:hidden flex items-center gap-1.5 px-3.5 py-2 rounded-xl text-xs font-semibold bg-slate-900 border border-slate-800 text-slate-200"
          >
            <SlidersHorizontal className="w-3.5 h-3.5 text-cyan-400" />
            <span>Settings</span>
          </button>
        </div>
      </div>

      {/* Main Studio Grid: Left (Editor & Audio Player), Right (Voice Settings Panel) */}
      <div className="flex-1 grid grid-cols-1 xl:grid-cols-12 gap-6 mt-6">
        {/* Left Column (8 cols): Voice Selector, Text Editor, Generation Controls, Audio Player */}
        <div className="xl:col-span-8 flex flex-col gap-6">
          {/* Voice Selector Bar */}
          <div className="flex flex-col sm:flex-row items-stretch sm:items-center gap-3">
            <div className="flex-1">
              <VoiceSelector
                voices={voices}
                selectedVoiceId={selectedVoiceId}
                onSelectVoice={onSelectVoice}
                onOpenSarvamModal={onOpenSarvamModal}
              />
            </div>

            {lastGeneration && (
              <button
                id="btn-regenerate-audio"
                type="button"
                onClick={handleRegenerate}
                disabled={generationStatus === 'generating' || generationStatus === 'streaming'}
                title="Regenerate audio with current parameters"
                className="flex items-center justify-center gap-1.5 px-4 py-3 rounded-xl text-xs font-semibold bg-slate-900 border border-slate-800 text-slate-300 hover:text-cyan-300 hover:border-cyan-500/40 transition-colors shrink-0"
              >
                <RotateCw className={`w-3.5 h-3.5 ${generationStatus === 'generating' ? 'animate-spin' : ''}`} />
                <span>Regenerate</span>
              </button>
            )}
          </div>

          {/* Text Editor */}
          <TextEditor
            value={text}
            onChange={setText}
            onGenerate={() => handleGenerate(isStreamMode)}
            onSave={handleSaveCurrentProject}
            isGenerating={generationStatus === 'generating' || generationStatus === 'streaming'}
          />

          {/* Generation Action Button & Stream Mode Switch */}
          <GenerationButton
            onGenerate={handleGenerate}
            status={generationStatus}
            isStreamMode={isStreamMode}
            onToggleStreamMode={setIsStreamMode}
            characterCount={text.length}
            progress={generationProgress}
          />

          {/* Custom Audio Player with real Web Audio API Waveform */}
          <div className="mt-2">
            <AudioPlayer
              audioUrl={activeAudioUrl}
              title={lastGeneration ? `${lastGeneration.voiceName} • ${lastGeneration.characterCount} chars` : undefined}
              subtitle={lastGeneration ? `Model: ${lastGeneration.modelId} • Format: ${lastGeneration.format.toUpperCase()}` : undefined}
              fileName={lastGeneration?.audioFileName}
            />
          </div>
        </div>

        {/* Right Column (4 cols): Settings Panel (Desktop) */}
        <div className="hidden xl:block xl:col-span-4">
          <div className="sticky top-6">
            <SettingsPanel
              settings={settings}
              onChangeSettings={setSettings}
              selectedModel={selectedModel}
              onChangeModel={setSelectedModel}
              outputFormat={outputFormat}
              onChangeFormat={setOutputFormat}
              onResetDefaults={() => setSettings(DEFAULT_SETTINGS)}
            />
          </div>
        </div>

        {/* Mobile Slide-in Settings Modal */}
        {showMobileSettings && (
          <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/80 backdrop-blur-md xl:hidden">
            <div className="w-full max-w-lg max-h-[90vh] overflow-y-auto">
              <SettingsPanel
                settings={settings}
                onChangeSettings={setSettings}
                selectedModel={selectedModel}
                onChangeModel={setSelectedModel}
                outputFormat={outputFormat}
                onChangeFormat={setOutputFormat}
                onResetDefaults={() => setSettings(DEFAULT_SETTINGS)}
              />
              <button
                type="button"
                onClick={() => setShowMobileSettings(false)}
                className="w-full mt-3 py-3 rounded-xl bg-slate-800 text-slate-100 font-semibold text-xs"
              >
                Done
              </button>
            </div>
          </div>
        )}
      </div>
    </div>
  );
};
