/**
 * NanoNavs Road Intelligence — Mobile Background Audio & MediaSession Keep-Alive
 *
 * Combines a silent looping HTML5 <audio> WAV stream + MediaSession API + Web Audio API.
 * Instructs mobile browsers (Android Chrome / iOS Safari) that an active navigation/media
 * session is running, reducing OS tab suspension when minimized or when switching apps.
 */

class BackgroundAudioKeepAlive {
  constructor() {
    this.audioCtx = null;
    this.oscillator = null;
    this.gainNode = null;
    this.audioEl = null;
    this.blobUrl = null;
    this.isRunning = false;
  }

  _createSilentWavUrl() {
    // 1 second of 8000 Hz 8-bit mono silence (8000 samples of 0x80 = 128 midpoint)
    const sampleRate = 8000;
    const numSamples = 8000;
    const buffer = new ArrayBuffer(44 + numSamples);
    const view = new DataView(buffer);

    const writeStr = (offset, str) => {
      for (let i = 0; i < str.length; i++) {
        view.setUint8(offset + i, str.charCodeAt(i));
      }
    };

    writeStr(0, 'RIFF');
    view.setUint32(4, 36 + numSamples, true);
    writeStr(8, 'WAVE');
    writeStr(12, 'fmt ');
    view.setUint32(16, 16, true); // PCM chunk size
    view.setUint16(20, 1, true);  // PCM format
    view.setUint16(22, 1, true);  // Mono
    view.setUint32(24, sampleRate, true);
    view.setUint32(28, sampleRate, true);
    view.setUint16(32, 1, true);
    view.setUint16(34, 8, true);
    writeStr(36, 'data');
    view.setUint32(40, numSamples, true);

    const bytes = new Uint8Array(buffer, 44);
    bytes.fill(128);

    const blob = new Blob([buffer], { type: 'audio/wav' });
    return URL.createObjectURL(blob);
  }

  start() {
    if (this.isRunning) {
      this.resume();
      return;
    }

    // 1. HTML5 <audio> silent loop + MediaSession (survives app switching better than WebAudio alone)
    try {
      if (!this.blobUrl) {
        this.blobUrl = this._createSilentWavUrl();
      }
      if (!this.audioEl) {
        this.audioEl = document.createElement('audio');
        this.audioEl.src = this.blobUrl;
        this.audioEl.loop = true;
        this.audioEl.volume = 0.01;
        this.audioEl.setAttribute('playsinline', 'true');
      }
      const playPromise = this.audioEl.play();
      if (playPromise && typeof playPromise.catch === 'function') {
        playPromise.catch(() => {});
      }

      if ('mediaSession' in navigator) {
        navigator.mediaSession.metadata = new MediaSessionMetadata({
          title: 'NanoNavs Telemetry Active',
          artist: 'Background Road Sensor Stream',
          album: 'NanoNavs Driver Rig',
        });
        navigator.mediaSession.playbackState = 'playing';
      }
    } catch (e) {
      console.warn('MediaSession audio keep-alive fallback:', e);
    }

    // 2. Web Audio API sub-audible oscillator backup
    try {
      const AudioContext = window.AudioContext || window.webkitAudioContext;
      if (AudioContext) {
        this.audioCtx = new AudioContext();
        this.oscillator = this.audioCtx.createOscillator();
        this.gainNode = this.audioCtx.createGain();

        this.oscillator.type = 'sine';
        this.oscillator.frequency.setValueAtTime(1.0, this.audioCtx.currentTime);
        this.gainNode.gain.setValueAtTime(0.0001, this.audioCtx.currentTime);

        this.oscillator.connect(this.gainNode);
        this.gainNode.connect(this.audioCtx.destination);
        this.oscillator.start();
      }
    } catch (e) {
      console.warn('WebAudio keep-alive could not start:', e);
    }

    this.isRunning = true;
    console.log('🔊 Mobile background audio & MediaSession keep-alive activated');
  }

  resume() {
    if (!this.isRunning) return;
    try {
      if (this.audioEl && this.audioEl.paused) {
        const p = this.audioEl.play();
        if (p && typeof p.catch === 'function') p.catch(() => {});
      }
      if (this.audioCtx && this.audioCtx.state === 'suspended') {
        this.audioCtx.resume().catch(() => {});
      }
      if ('mediaSession' in navigator) {
        navigator.mediaSession.playbackState = 'playing';
      }
    } catch (e) {}
  }

  stop() {
    if (!this.isRunning) return;
    try {
      if (this.audioEl) {
        this.audioEl.pause();
        this.audioEl.currentTime = 0;
      }
      if ('mediaSession' in navigator) {
        navigator.mediaSession.playbackState = 'none';
      }
      if (this.oscillator) {
        this.oscillator.stop();
        this.oscillator.disconnect();
      }
      if (this.audioCtx && this.audioCtx.state !== 'closed') {
        this.audioCtx.close();
      }
    } catch (e) {}
    this.isRunning = false;
    console.log('🔇 Mobile background audio keep-alive stopped');
  }
}

window.keepAliveEngine = new BackgroundAudioKeepAlive();
