import { convertBlobToDataUrl } from './speechCapture';

export interface ContinuousListeningConfig {
  maxRecordingMs: number;
  silenceTimeoutMs: number;
}

export type ContinuousListeningEvent =
  | { type: 'utterance_end'; audioBlob: Blob; audioDataUrl: string }
  | { type: 'silence_timeout' }
  | { type: 'voice_start' }
  | { type: 'interrupt' }
  | { type: 'error'; error: Error };

const DEFAULT_CONFIG: ContinuousListeningConfig = {
  maxRecordingMs: 15000,
  silenceTimeoutMs: 5000,
};

/**
 * Simplified continuous listening: keeps the mic stream open,
 * but only records when explicitly told to via startNextRecording().
 * The orchestrator controls when to record (after TTS finishes).
 */
export class ContinuousListeningService {
  private config: ContinuousListeningConfig;
  private stream: MediaStream | null = null;
  private mediaRecorder: MediaRecorder | null = null;
  private audioChunks: Blob[] = [];
  private onEvent: ((event: ContinuousListeningEvent) => void) | null = null;
  private active = false;
  private muted = false;
  private recordingTimeoutId: number | null = null;
  private silenceTimerId: number | null = null;
  private recording = false;

  constructor(config?: Partial<ContinuousListeningConfig>) {
    this.config = { ...DEFAULT_CONFIG, ...config };
  }

  static isSupported(): boolean {
    return (
      typeof navigator !== 'undefined' && !!navigator.mediaDevices?.getUserMedia && typeof MediaRecorder !== 'undefined'
    );
  }

  /** Open the mic stream. Does NOT start recording yet. */
  async start(onEvent: (event: ContinuousListeningEvent) => void): Promise<void> {
    if (this.active) return;
    if (!ContinuousListeningService.isSupported()) {
      throw new Error('Browser does not support audio recording');
    }

    this.onEvent = onEvent;
    this.active = true;

    this.stream = await navigator.mediaDevices.getUserMedia({
      audio: {
        echoCancellation: true,
        noiseSuppression: true,
        autoGainControl: true,
      },
    });
  }

  /** Close everything. */
  stop(): void {
    this.active = false;
    this.recording = false;
    this.clearTimers();
    this.stopRecordingInternal(false);
    this.stream?.getTracks().forEach(track => track.stop());
    this.stream = null;
    this.onEvent = null;
  }

  /** Mute: stop any active recording, discard audio. */
  mute(): void {
    this.muted = true;
    this.stopRecordingInternal(false);
    this.clearTimers();
  }

  /** Unmute does NOT auto-start recording. Call startNextRecording() explicitly. */
  unmute(): void {
    this.muted = false;
  }

  /**
   * Start a single recording session (up to maxRecordingMs).
   * When it ends, emits 'utterance_end' and stops.
   * The orchestrator must call this again for the next turn.
   */
  startNextRecording(): void {
    if (!this.stream || !this.active || this.muted || this.recording) return;

    this.recording = true;
    this.audioChunks = [];
    this.mediaRecorder = new MediaRecorder(this.stream);

    this.mediaRecorder.ondataavailable = event => {
      if (event.data.size > 0) {
        this.audioChunks.push(event.data);
      }
    };

    this.mediaRecorder.onstop = () => {
      this.recording = false;

      if (this.audioChunks.length > 0 && !this.muted && this.active) {
        const audioBlob = new Blob(this.audioChunks, { type: 'audio/webm' });
        this.audioChunks = [];

        convertBlobToDataUrl(audioBlob)
          .then(audioDataUrl => {
            this.onEvent?.({ type: 'utterance_end', audioBlob, audioDataUrl });
          })
          .catch(error => {
            this.onEvent?.({
              type: 'error',
              error: error instanceof Error ? error : new Error('Failed to convert audio'),
            });
          });
      } else {
        this.audioChunks = [];
      }
    };

    this.mediaRecorder.start(500);
    this.onEvent?.({ type: 'voice_start' });

    // Auto-stop after max duration
    this.recordingTimeoutId = window.setTimeout(() => {
      this.finishRecording();
    }, this.config.maxRecordingMs);

    // Silence timeout (no speech for a while after recording started)
    this.startSilenceTimer();
  }

  /** Stop current recording and emit the audio. */
  finishRecording(): void {
    this.clearTimers();
    if (this.mediaRecorder?.state === 'recording') {
      this.mediaRecorder.stop();
    }
  }

  isActive(): boolean {
    return this.active;
  }

  isMuted(): boolean {
    return this.muted;
  }

  isRecording(): boolean {
    return this.recording;
  }

  updateConfig(config: Partial<ContinuousListeningConfig>): void {
    this.config = { ...this.config, ...config };
  }

  private stopRecordingInternal(emit: boolean): void {
    this.clearTimers();
    this.recording = false;

    if (this.mediaRecorder?.state === 'recording') {
      if (!emit) {
        this.audioChunks = [];
        this.mediaRecorder.ondataavailable = null;
        this.mediaRecorder.onstop = () => {
          this.audioChunks = [];
        };
      }
      this.mediaRecorder.stop();
    }
    this.mediaRecorder = null;
  }

  private startSilenceTimer(): void {
    this.clearSilenceTimer();
    this.silenceTimerId = window.setTimeout(() => {
      if (this.active && !this.muted) {
        this.onEvent?.({ type: 'silence_timeout' });
      }
    }, this.config.silenceTimeoutMs);
  }

  private clearSilenceTimer(): void {
    if (this.silenceTimerId !== null) {
      clearTimeout(this.silenceTimerId);
      this.silenceTimerId = null;
    }
  }

  private clearTimers(): void {
    if (this.recordingTimeoutId !== null) {
      clearTimeout(this.recordingTimeoutId);
      this.recordingTimeoutId = null;
    }
    this.clearSilenceTimer();
  }
}
