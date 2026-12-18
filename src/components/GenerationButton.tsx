import React, { useEffect, useState } from 'react';
import { Sparkles, Radio, Loader2 } from 'lucide-react';

export type GenerationStatus = 'idle' | 'generating' | 'streaming' | 'ready' | 'error';

export interface GenerationProgress {
  percent: number;
  completedChunks: number;
  totalChunks: number;
}

interface GenerationButtonProps {
  onGenerate: (streamMode: boolean) => void;
  status: GenerationStatus;
  disabled?: boolean;
  isStreamMode: boolean;
  onToggleStreamMode: (enabled: boolean) => void;
  characterCount: number;
  progress?: GenerationProgress | null;
}

export const GenerationButton: React.FC<GenerationButtonProps> = ({
  onGenerate,
  status,
  disabled = false,
  isStreamMode,
  onToggleStreamMode,
  characterCount,
  progress = null,
}) => {
  const isBusy = status === 'generating' || status === 'streaming';
  const showProgressBar = isBusy && progress && progress.totalChunks > 1;
  const [elapsedSeconds, setElapsedSeconds] = useState(0);

  useEffect(() => {
    if (!isBusy) {
      setElapsedSeconds(0);
      return;
    }
    const startedAt = Date.now();
    const timer = setInterval(() => {
      setElapsedSeconds(Math.floor((Date.now() - startedAt) / 1000));
    }, 1000);
    return () => clearInterval(timer);
  }, [isBusy]);

  const formatElapsed = (sec: number) => {
    const m = Math.floor(sec / 60);
    const s = sec % 60;
    return `${m}:${s.toString().padStart(2, '0')}`;
  };

  return (
    <div className="space-y-2.5">
      <div className="flex flex-col sm:flex-row items-stretch sm:items-center gap-3">
        {/* Stream Toggle Pill */}
        <button
          id="toggle-stream-mode"
          type="button"
          onClick={() => onToggleStreamMode(!isStreamMode)}
          title="Stream audio chunks in real-time as they are synthesized"
          className={`flex items-center justify-center gap-2 px-3.5 py-3 rounded-xl border text-xs font-semibold transition-all ${
            isStreamMode
              ? 'bg-cyan-500/15 text-cyan-300 border-cyan-500/40 shadow-sm shadow-cyan-500/10'
              : 'bg-slate-900/90 text-slate-400 border-slate-800 hover:text-slate-200'
          }`}
        >
          <Radio className={`w-3.5 h-3.5 ${isStreamMode ? 'text-cyan-400 animate-pulse' : 'text-slate-500'}`} />
          <span>Real-Time Streaming</span>
        </button>

        {/* Main Generate Action Button */}
        <button
          id="btn-trigger-generation"
          type="button"
          onClick={() => onGenerate(isStreamMode)}
          disabled={disabled || isBusy || characterCount === 0}
          className="flex-1 flex items-center justify-center gap-2.5 px-6 py-3.5 rounded-xl font-bold text-sm bg-gradient-to-r from-cyan-500 via-blue-600 to-indigo-600 hover:from-cyan-400 hover:via-blue-500 hover:to-indigo-500 active:scale-[0.99] text-white shadow-lg shadow-cyan-500/20 disabled:opacity-40 disabled:cursor-not-allowed disabled:shadow-none transition-all cursor-pointer group"
        >
          {status === 'generating' ? (
            <>
              <Loader2 className="w-4 h-4 animate-spin text-white" />
              <span>
                {showProgressBar
                  ? `Generating Speech... ${progress.percent}% (${progress.completedChunks}/${progress.totalChunks} batches • ${formatElapsed(elapsedSeconds)})`
                  : `Generating Speech... (${formatElapsed(elapsedSeconds)})`}
              </span>
            </>
          ) : status === 'streaming' ? (
            <>
              <Radio className="w-4 h-4 animate-pulse text-cyan-200" />
              <span>
                {showProgressBar
                  ? `Streaming Audio... ${progress.percent}% (${progress.completedChunks}/${progress.totalChunks} batches • ${formatElapsed(elapsedSeconds)})`
                  : `Streaming Audio... (${formatElapsed(elapsedSeconds)})`}
              </span>
            </>
          ) : (
            <>
              <Sparkles className="w-4 h-4 text-cyan-200 group-hover:rotate-12 transition-transform" />
              <span>{isStreamMode ? 'Stream Speech' : 'Generate Speech'}</span>
              <span className="text-xs opacity-75 font-normal ml-1">
                ({characterCount} chars)
              </span>
            </>
          )}
        </button>
      </div>

      {showProgressBar && (
        <div className="px-1">
          <div className="h-1.5 w-full rounded-full bg-slate-800/90 overflow-hidden">
            <div
              className="h-full rounded-full bg-gradient-to-r from-cyan-400 via-blue-500 to-indigo-500 transition-all duration-300"
              style={{ width: `${Math.max(4, Math.min(100, progress.percent))}%` }}
            />
          </div>
        </div>
      )}
    </div>
  );
};
