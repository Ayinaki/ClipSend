/**
 * Video Preview Module
 */

import { toFileUrl } from './utils/file-url.js';

export class VideoPreview {
  constructor(videoElement, onTimeUpdate, onDurationChange) {
    this.video = videoElement;
    this.onTimeUpdate = onTimeUpdate;
    
    this.video.addEventListener('timeupdate', () => {
      if (this.onTimeUpdate) {
        this.onTimeUpdate(this.video.currentTime);
      }
    });

    this.video.addEventListener('durationchange', () => {
      if (onDurationChange) {
        onDurationChange(this.video.duration);
      }
    });
  }

  load(filePath) {
    // Paths go through toFileUrl, not string concatenation: a `#` or `%` in
    // the file name would otherwise be read as URL syntax and load nothing.
    this.video.src = toFileUrl(filePath);
    this.video.load();
  }

  play() {
    this.video.play();
  }

  pause() {
    this.video.pause();
  }
  
  togglePlay() {
    if (this.video.paused) {
      this.play();
    } else {
      this.pause();
    }
  }

  seekTo(seconds) {
    if (seconds >= 0 && seconds <= this.video.duration) {
      this.video.currentTime = seconds;
    }
  }

  frameStep(frames, fps) {
    const frameDuration = 1 / fps;
    const newTime = this.video.currentTime + (frames * frameDuration);
    this.seekTo(Math.max(0, Math.min(newTime, this.video.duration)));
  }

  isPlaying() {
    return !this.video.paused;
  }
  
  setVolume(level) {
    this.video.volume = level;
  }

  setMuted(isMuted) {
    this.video.muted = isMuted;
  }

  /** Preview playback speed (0.25x–4x; 1 = normal). */
  setPlaybackRate(rate) {
    const r = Number(rate);
    if (isFinite(r) && r > 0) {
      this.video.playbackRate = r;
    }
  }
  
  getCurrentTime() {
    return this.video.currentTime;
  }
  
  onPlayStateChange(callback) {
    this.video.addEventListener('play', () => callback(true));
    this.video.addEventListener('pause', () => callback(false));
  }
}
