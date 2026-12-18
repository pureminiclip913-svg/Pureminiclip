import React, { useState, useRef, useEffect } from 'react';
import {
  ChevronDown,
  Search,
  Volume2,
  VolumeX,
  Play,
  Pause,
  Loader2,
  Sparkles,
  Check,
  User,
  X,
  Key,
} from 'lucide-react';
import { Voice } from '../types';

interface VoiceSelectorProps {
  voices: Voice[];
  selectedVoiceId: string;
  onSelectVoice: (voiceId: string) => void;
  onOpenSarvamModal?: () => void;
  className?: string;
}

export const VoiceSelector: React.FC<VoiceSelectorProps> = ({
  voices,
  selectedVoiceId,
  onSelectVoice,
  onOpenSarvamModal,
  className = '',
}) => {
  const [isOpen, setIsOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');
  const [providerFilter, setProviderFilter] = useState<'all' | 'google' | 'sarvam' | 'mithi'>('all');
  const [genderFilter, setGenderFilter] = useState<'all' | 'female' | 'male'>('all');
  const [previewingVoiceId, setPreviewingVoiceId] = useState<string | null>(null);
  const [loadingVoiceId, setLoadingVoiceId] = useState<string | null>(null);
  const audioPreviewRef = useRef<HTMLAudioElement | null>(null);

  const selectedVoice = voices.find((v) => v.voice_id === selectedVoiceId) || voices[0];
  const isSelectedVoiceGoogle = selectedVoice?.provider === 'google' || selectedVoice?.voice_id?.startsWith('google-');
  const isSelectedVoiceMithi = selectedVoice?.provider === 'mithi' || selectedVoice?.voice_id?.startsWith('mithi-hi-');
  const isSelectedVoiceSarvam = selectedVoice?.provider === 'sarvam' || selectedVoice?.voice_id?.startsWith('sarvam-');

  // Stop preview on modal close
  useEffect(() => {
    if (!isOpen && audioPreviewRef.current) {
      audioPreviewRef.current.pause();
      audioPreviewRef.current.currentTime = 0;
      setPreviewingVoiceId(null);
      setLoadingVoiceId(null);
    }
  }, [isOpen]);

  // Clean up audio element on unmount
  useEffect(() => {
    return () => {
      if (audioPreviewRef.current) {
        audioPreviewRef.current.pause();
        audioPreviewRef.current = null;
      }
    };
  }, []);

  const handlePreview = (e: React.MouseEvent, voice: Voice) => {
    e.stopPropagation();
    if (!voice.preview_url) return;

    if (previewingVoiceId === voice.voice_id || loadingVoiceId === voice.voice_id) {
      if (audioPreviewRef.current) {
        audioPreviewRef.current.pause();
        audioPreviewRef.current.currentTime = 0;
      }
      setPreviewingVoiceId(null);
      setLoadingVoiceId(null);
      return;
    }

    if (!audioPreviewRef.current) {
      audioPreviewRef.current = new Audio();
    } else {
      audioPreviewRef.current.pause();
      audioPreviewRef.current.currentTime = 0;
    }

    setLoadingVoiceId(voice.voice_id);
    setPreviewingVoiceId(null);

    const audio = audioPreviewRef.current;
    audio.src = voice.preview_url;

    audio.onended = () => {
      setPreviewingVoiceId(null);
      setLoadingVoiceId(null);
    };

    audio.onerror = () => {
      setPreviewingVoiceId(null);
      setLoadingVoiceId(null);
    };

    audio
      .play()
      .then(() => {
        setLoadingVoiceId(null);
        setPreviewingVoiceId(voice.voice_id);
      })
      .catch((err) => {
        console.warn('Audio preview playback blocked or interrupted:', err);
        setLoadingVoiceId(null);
        setPreviewingVoiceId(null);
      });
  };

  const filteredVoices = voices.filter((v) => {
    const isGoogle = v.provider === 'google' || v.voice_id.startsWith('google-');
    const isSarvam = v.provider === 'sarvam' || v.voice_id.startsWith('sarvam-');
    const isMithi = v.provider === 'mithi' || v.voice_id.startsWith('mithi-hi-');
    const matchesProvider =
      providerFilter === 'all' ||
      (providerFilter === 'google' && isGoogle) ||
      (providerFilter === 'sarvam' && isSarvam) ||
      (providerFilter === 'mithi' && isMithi);

    const matchesSearch =
      v.name.toLowerCase().includes(searchQuery.toLowerCase()) ||
      v.description?.toLowerCase().includes(searchQuery.toLowerCase()) ||
      v.labels?.accent?.toLowerCase().includes(searchQuery.toLowerCase()) ||
      v.labels?.use_case?.toLowerCase().includes(searchQuery.toLowerCase());

    const voiceGender = v.labels?.gender?.toLowerCase() || '';
    const matchesGender =
      genderFilter === 'all' ||
      (genderFilter === 'female' && voiceGender.includes('female')) ||
      (genderFilter === 'male' && voiceGender.includes('male') && !voiceGender.includes('female'));

    return matchesProvider && matchesSearch && matchesGender;
  });

  return (
    <div className={`relative ${className}`}>
      {/* Trigger Button */}
      <button
        id="btn-open-voice-selector"
        type="button"
        onClick={() => setIsOpen(!isOpen)}
        className="w-full flex items-center justify-between p-3 rounded-xl bg-slate-900/90 hover:bg-slate-900 border border-slate-800 hover:border-slate-700 transition-all text-left group"
      >
        <div className="flex items-center gap-3 overflow-hidden">
          <div className={`w-9 h-9 rounded-lg border flex items-center justify-center font-bold text-sm shrink-0 ${
            isSelectedVoiceGoogle
              ? 'bg-emerald-950/40 border-emerald-500/40 text-emerald-300'
              : isSelectedVoiceMithi
              ? 'bg-violet-950/40 border-violet-500/40 text-violet-300'
              : isSelectedVoiceSarvam
              ? 'bg-orange-950/40 border-orange-500/40 text-orange-300'
              : 'bg-gradient-to-tr from-cyan-600/30 to-blue-600/30 border-cyan-500/30 text-cyan-300'
          }`}>
            {selectedVoice?.name?.charAt(0) || 'V'}
          </div>
          <div className="truncate">
            <div className="flex items-center gap-2">
              <span className="font-semibold text-slate-100 text-sm">{selectedVoice?.name || 'Select a Voice'}</span>
              {isSelectedVoiceGoogle ? (
                <span className="px-1.5 py-0.5 rounded-full text-[10px] font-semibold bg-emerald-950/80 text-emerald-400 border border-emerald-700/60">
                  Google Free
                </span>
              ) : isSelectedVoiceMithi ? (
                <span className="px-1.5 py-0.5 rounded-full text-[10px] font-semibold bg-violet-950/80 text-violet-300 border border-violet-700/60">
                  Mithi v1 Edge
                </span>
              ) : (
                <span className="px-1.5 py-0.5 rounded-full text-[10px] font-semibold bg-orange-950/80 text-orange-400 border border-orange-700/60">
                  Sarvam AI
                </span>
              )}
              {selectedVoice?.labels?.gender && (
                <span className="px-1.5 py-0.2 rounded text-[10px] bg-slate-800 text-slate-400 capitalize">
                  {selectedVoice.labels.gender}
                </span>
              )}
            </div>
            <p className="text-xs text-slate-400 truncate">
              {selectedVoice?.labels?.accent || 'Neural Voice'} • {selectedVoice?.labels?.use_case || 'Versatile'}
            </p>
          </div>
        </div>

        <div className="flex items-center gap-1.5 ml-2 text-slate-400 group-hover:text-slate-200">
          {selectedVoice?.preview_url && (
            <div
              onClick={(e) => handlePreview(e, selectedVoice)}
              title={
                loadingVoiceId === selectedVoice.voice_id
                  ? 'Loading voice sample...'
                  : previewingVoiceId === selectedVoice.voice_id
                  ? 'Pause voice sample'
                  : 'Play voice sample'
              }
              className="p-1.5 rounded-lg hover:bg-slate-800 hover:text-cyan-300 transition-colors cursor-pointer"
            >
              {loadingVoiceId === selectedVoice.voice_id ? (
                <Loader2 className="w-4 h-4 text-cyan-400 animate-spin" />
              ) : previewingVoiceId === selectedVoice.voice_id ? (
                <Pause className="w-4 h-4 text-cyan-400 fill-cyan-400" />
              ) : (
                <Play className="w-4 h-4" />
              )}
            </div>
          )}
          <ChevronDown className="w-4 h-4" />
        </div>
      </button>

      {/* Voice Selection Dropdown Modal */}
      {isOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/70 backdrop-blur-md">
          <div
            className="w-full max-w-xl max-h-[85vh] bg-[#0c101a] border border-slate-800 rounded-2xl shadow-2xl flex flex-col overflow-hidden animate-in fade-in zoom-in-95 duration-150"
            onClick={(e) => e.stopPropagation()}
          >
            {/* Modal Header */}
            <div className="p-4 border-b border-slate-800/80 flex items-center justify-between">
              <div>
                <h3 className="font-bold text-slate-100 text-base">Select Voice</h3>
                <p className="text-xs text-slate-400">Choose from available AI voices</p>
              </div>
              <button
                id="btn-close-voice-modal"
                onClick={() => setIsOpen(false)}
                className="p-1.5 rounded-lg text-slate-400 hover:text-slate-100 hover:bg-slate-800 transition-colors"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            {/* Search and Filters */}
            <div className="p-4 border-b border-slate-800/60 bg-slate-950/40 space-y-3">
              <div className="relative">
                <Search className="w-4 h-4 absolute left-3 top-1/2 -translate-y-1/2 text-slate-500" />
                <input
                  id="voice-search-input"
                  type="text"
                  placeholder="Search by voice name, accent, tone..."
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                  className="w-full pl-9 pr-4 py-2 rounded-xl bg-slate-900 border border-slate-800 text-sm text-slate-100 placeholder:text-slate-500 focus:outline-none focus:border-cyan-500/50"
                />
              </div>

              {/* Provider and Gender Filter Tabs */}
              <div className="flex flex-wrap items-center gap-2">
                <div className="flex items-center gap-1">
                  <button
                    type="button"
                    onClick={() => setProviderFilter('all')}
                    className={`px-2.5 py-1 rounded-lg text-xs font-medium transition-colors ${
                      providerFilter === 'all'
                        ? 'bg-cyan-500/20 text-cyan-300 border border-cyan-500/30'
                        : 'bg-slate-900 text-slate-400 border border-slate-800 hover:text-slate-200'
                    }`}
                  >
                    All
                  </button>
                  <button
                    type="button"
                    onClick={() => setProviderFilter('google')}
                    className={`px-2.5 py-1 rounded-lg text-xs font-medium transition-colors flex items-center gap-1 ${
                      providerFilter === 'google'
                        ? 'bg-emerald-500/20 text-emerald-300 border border-emerald-500/30'
                        : 'bg-slate-900 text-emerald-400 border border-emerald-950 hover:text-emerald-300'
                    }`}
                  >
                    <span className="w-1.5 h-1.5 rounded-full bg-emerald-400" />
                    Google Free
                  </button>
                  <button
                    type="button"
                    onClick={() => setProviderFilter('sarvam')}
                    className={`px-2.5 py-1 rounded-lg text-xs font-medium transition-colors flex items-center gap-1 ${
                      providerFilter === 'sarvam'
                        ? 'bg-orange-500/20 text-orange-300 border border-orange-500/30'
                        : 'bg-slate-900 text-orange-400 border border-orange-950 hover:text-orange-300'
                    }`}
                  >
                    <span className="w-1.5 h-1.5 rounded-full bg-orange-400" />
                    Sarvam AI
                  </button>
                  <button
                    type="button"
                    onClick={() => setProviderFilter('mithi')}
                    className={`px-2.5 py-1 rounded-lg text-xs font-medium transition-colors flex items-center gap-1 ${
                      providerFilter === 'mithi'
                        ? 'bg-violet-500/20 text-violet-300 border border-violet-500/30'
                        : 'bg-slate-900 text-violet-400 border border-violet-950 hover:text-violet-300'
                    }`}
                  >
                    <span className="w-1.5 h-1.5 rounded-full bg-violet-400" />
                    Mithi AI
                  </button>
                </div>

                <div className="h-4 w-px bg-slate-800 mx-1 hidden sm:block" />

                <div className="flex items-center gap-1">
                  <button
                    type="button"
                    onClick={() => setGenderFilter('all')}
                    className={`px-2.5 py-1 rounded-lg text-xs font-medium transition-colors ${
                      genderFilter === 'all'
                        ? 'bg-slate-800 text-slate-200 border border-slate-700'
                        : 'bg-slate-900/60 text-slate-400 border border-slate-800'
                    }`}
                  >
                    All Genders
                  </button>
                  <button
                    type="button"
                    onClick={() => setGenderFilter('female')}
                    className={`px-2.5 py-1 rounded-lg text-xs font-medium transition-colors ${
                      genderFilter === 'female'
                        ? 'bg-slate-800 text-slate-200 border border-slate-700'
                        : 'bg-slate-900/60 text-slate-400 border border-slate-800'
                    }`}
                  >
                    Female
                  </button>
                  <button
                    type="button"
                    onClick={() => setGenderFilter('male')}
                    className={`px-2.5 py-1 rounded-lg text-xs font-medium transition-colors ${
                      genderFilter === 'male'
                        ? 'bg-slate-800 text-slate-200 border border-slate-700'
                        : 'bg-slate-900/60 text-slate-400 border border-slate-800'
                    }`}
                  >
                    Male
                  </button>
                </div>

                <span className="ml-auto text-xs text-slate-400 font-mono">
                  {filteredVoices.length} found
                </span>
              </div>
            </div>

            {/* Voices List */}
            {providerFilter === 'sarvam' && (
              <div className="mx-3 mt-3 p-3 rounded-xl bg-orange-500/10 border border-orange-500/20 flex items-center justify-between gap-2 text-xs">
                <div className="flex items-center gap-2 text-orange-300 min-w-0">
                  <Sparkles className="w-3.5 h-3.5 text-orange-400 shrink-0" />
                  <span className="truncate">Sarvam AI Bulbul v3 Neural Voices</span>
                </div>
                {onOpenSarvamModal && (
                  <button
                    type="button"
                    onClick={(e) => {
                      e.stopPropagation();
                      onOpenSarvamModal();
                    }}
                    className="px-2.5 py-1 rounded-lg text-[11px] font-semibold bg-orange-500/20 hover:bg-orange-500/30 text-orange-200 border border-orange-500/30 transition-colors flex items-center gap-1 shrink-0"
                  >
                    <Key className="w-3 h-3" />
                    <span>Add/Update Key</span>
                  </button>
                )}
              </div>
            )}

            {providerFilter === 'mithi' && (
              <div className="mx-3 mt-3 p-3 rounded-xl bg-violet-500/10 border border-violet-500/20 flex flex-wrap items-center justify-between gap-2 text-xs">
                <div className="flex items-center gap-2 text-violet-300 min-w-0">
                  <Sparkles className="w-3.5 h-3.5 text-violet-400 shrink-0" />
                  <span className="font-semibold">Mithi v1 Edge</span>
                </div>
                <div className="flex items-center gap-1.5">
                  <span className="px-2 py-0.5 rounded-md text-[10px] font-semibold bg-violet-950/80 text-violet-300 border border-violet-700/50">
                    Free Open-Source Model
                  </span>
                  <span className="px-2 py-0.5 rounded-md text-[10px] font-semibold bg-emerald-950/80 text-emerald-300 border border-emerald-700/50">
                    No TTS API Credits
                  </span>
                </div>
              </div>
            )}

            <div className="flex-1 overflow-y-auto p-3 space-y-2 max-h-[50vh]">
              {filteredVoices.map((voice) => {
                const isSelected = voice.voice_id === selectedVoiceId;
                const isPreviewing = previewingVoiceId === voice.voice_id;
                const isLoading = loadingVoiceId === voice.voice_id;
                const isVoiceGoogle = voice.provider === 'google' || voice.voice_id.startsWith('google-');
                const isVoiceMithi = voice.provider === 'mithi' || voice.voice_id.startsWith('mithi-hi-');
                const isVoiceSarvam = voice.provider === 'sarvam' || voice.voice_id.startsWith('sarvam-');

                return (
                  <div
                    key={voice.voice_id}
                    id={`voice-option-${voice.voice_id}`}
                    onClick={() => {
                      onSelectVoice(voice.voice_id);
                      setIsOpen(false);
                    }}
                    className={`p-3 rounded-xl border flex items-center justify-between cursor-pointer transition-all ${
                      isSelected
                        ? 'bg-cyan-500/10 border-cyan-500/40 text-slate-100 shadow-sm'
                        : 'bg-slate-900/60 border-slate-800 hover:bg-slate-900 hover:border-slate-700'
                    }`}
                  >
                    <div className="flex items-center gap-3 overflow-hidden">
                      <div className={`w-8 h-8 rounded-lg border flex items-center justify-center text-xs font-bold shrink-0 ${
                        isVoiceGoogle
                          ? 'bg-emerald-950/50 border-emerald-800/50 text-emerald-300'
                          : isVoiceMithi
                          ? 'bg-violet-950/50 border-violet-800/50 text-violet-300'
                          : isVoiceSarvam
                          ? 'bg-orange-950/50 border-orange-800/50 text-orange-300'
                          : 'bg-slate-800 border-slate-700 text-slate-300'
                      }`}>
                        {voice.name.charAt(0)}
                      </div>
                      <div className="truncate">
                        <div className="flex items-center gap-1.5 flex-wrap">
                          <span className="font-semibold text-sm text-slate-100">{voice.name}</span>
                          {isVoiceGoogle ? (
                            <span className="px-1.5 py-0.5 rounded-full text-[10px] font-semibold bg-emerald-950/80 text-emerald-400 border border-emerald-700/60">
                              Google Free
                            </span>
                          ) : isVoiceMithi ? (
                            <span className="px-1.5 py-0.5 rounded-full text-[10px] font-semibold bg-violet-950/80 text-violet-300 border border-violet-700/60">
                              Mithi v1 Edge
                            </span>
                          ) : (
                            <span className="px-1.5 py-0.5 rounded-full text-[10px] font-semibold bg-orange-950/80 text-orange-400 border border-orange-700/60">
                              Sarvam AI
                            </span>
                          )}
                          {voice.labels?.gender && (
                            <span className="px-1.5 py-0.2 rounded text-[10px] bg-slate-800 text-slate-400 capitalize">
                              {voice.labels.gender}
                            </span>
                          )}
                          {voice.labels?.accent && (
                            <span className="px-1.5 py-0.2 rounded text-[10px] bg-slate-800 text-slate-400">
                              {voice.labels.accent}
                            </span>
                          )}
                        </div>
                        {voice.description && (
                          <p className="text-xs text-slate-400 truncate max-w-sm mt-0.5">
                            {voice.description}
                          </p>
                        )}
                      </div>
                    </div>

                    <div className="flex items-center gap-2 ml-3 shrink-0">
                      {voice.preview_url && (
                        <button
                          type="button"
                          id={`btn-preview-voice-${voice.voice_id}`}
                          onClick={(e) => handlePreview(e, voice)}
                          disabled={isLoading}
                          title={
                            isLoading
                              ? 'Loading sample...'
                              : isPreviewing
                              ? 'Pause sample'
                              : 'Play voice sample'
                          }
                          className={`p-2 rounded-lg border transition-colors ${
                            isPreviewing
                              ? 'bg-cyan-500 text-slate-950 border-cyan-400'
                              : isLoading
                              ? 'bg-slate-800 text-cyan-400 border-cyan-500/30'
                              : 'bg-slate-800 text-slate-300 border-slate-700 hover:text-cyan-300 hover:border-cyan-500/30'
                          }`}
                        >
                          {isLoading ? (
                            <Loader2 className="w-3.5 h-3.5 animate-spin text-cyan-400" />
                          ) : isPreviewing ? (
                            <Pause className="w-3.5 h-3.5 fill-current" />
                          ) : (
                            <Play className="w-3.5 h-3.5 fill-current" />
                          )}
                        </button>
                      )}

                      {isSelected && (
                        <div className="w-6 h-6 rounded-full bg-cyan-500 text-slate-950 flex items-center justify-center">
                          <Check className="w-3.5 h-3.5 stroke-[3]" />
                        </div>
                      )}
                    </div>
                  </div>
                );
              })}

              {filteredVoices.length === 0 && (
                <div className="p-8 text-center text-slate-400">
                  <p className="text-sm font-medium">No voices matching your filter</p>
                  <p className="text-xs text-slate-400 mt-1">Try clearing your search query</p>
                </div>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
