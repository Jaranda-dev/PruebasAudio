import { Component } from '@angular/core';
import { SocketService } from '../services/socket';
import { Subscription } from 'rxjs';
import { CommonModule } from '@angular/common';

@Component({
  selector: 'app-listen',
  standalone: true,
  imports: [CommonModule],
  templateUrl: './listen.html',
  styleUrl: './listen.css'
})
export class Listen {
  private audioContext: AudioContext | null = null;
  private scheduledTime = 0;
  private audioSub: Subscription | null = null;
  private collectedChunks: ArrayBuffer[] = [];
  isListening = false;
  downloadUrl: string | null = null;

  constructor(private socketService: SocketService) {}

  toggleListening() {
    if (this.isListening) {
      this.stopListening();
    } else {
      this.startListening();
    }
  }

  startListening() {
    const AudioCtx = (window as any).AudioContext || (window as any).webkitAudioContext;
    if (!this.audioContext) this.audioContext = new AudioCtx();
    const actx = this.audioContext;
    if (!actx) {
      console.error('AudioContext not available');
      return;
    }
    this.scheduledTime = actx.currentTime + 0.1;

    this.audioSub = this.socketService.getAudio().subscribe((arrayBuffer: ArrayBuffer) => {
      try {
        const float32 = new Float32Array(arrayBuffer);
        this.collectedChunks.push(arrayBuffer.slice(0));
        const buffer = actx.createBuffer(1, float32.length, actx.sampleRate);
        buffer.getChannelData(0).set(float32);
        const src = actx.createBufferSource();
        src.buffer = buffer;
        src.connect(actx.destination);
        if (this.scheduledTime < actx.currentTime) this.scheduledTime = actx.currentTime + 0.05;
        src.start(this.scheduledTime);
        this.scheduledTime += buffer.duration;
        src.onended = () => { try { src.disconnect(); } catch (e) {} };
      } catch (err) {
        console.error('Error playing PCM chunk', err);
      }
    });

    this.isListening = true;
  }

  stopListening() {
    if (this.audioSub) {
      this.audioSub.unsubscribe();
      this.audioSub = null;
    }
    this.isListening = false;
    this.scheduledTime = 0;
  }

  download() {
    if (!this.collectedChunks || this.collectedChunks.length === 0) return;
    const sampleRate = this.audioContext ? this.audioContext.sampleRate : 48000;
    const blob = this.mergeFloat32ToWav(this.collectedChunks, sampleRate);
    if (this.downloadUrl) try { URL.revokeObjectURL(this.downloadUrl); } catch (e) {}
    this.downloadUrl = URL.createObjectURL(blob);
  }

  private mergeFloat32ToWav(buffers: ArrayBuffer[], sampleRate: number) {
    let totalSamples = 0;
    const floatArrays: Float32Array[] = [];
    for (const ab of buffers) {
      const f = new Float32Array(ab);
      floatArrays.push(f);
      totalSamples += f.length;
    }
    const buffer = new ArrayBuffer(44 + totalSamples * 2);
    const view = new DataView(buffer);

    function writeString(dataview: DataView, offset: number, str: string) {
      for (let i = 0; i < str.length; i++) {
        dataview.setUint8(offset + i, str.charCodeAt(i));
      }
    }

    writeString(view, 0, 'RIFF');
    view.setUint32(4, 36 + totalSamples * 2, true);
    writeString(view, 8, 'WAVE');
    writeString(view, 12, 'fmt ');
    view.setUint32(16, 16, true);
    view.setUint16(20, 1, true);
    view.setUint16(22, 1, true);
    view.setUint32(24, sampleRate, true);
    view.setUint32(28, sampleRate * 2, true);
    view.setUint16(32, 2, true);
    view.setUint16(34, 16, true);
    writeString(view, 36, 'data');
    view.setUint32(40, totalSamples * 2, true);

    let offset = 44;
    for (const f of floatArrays) {
      for (let i = 0; i < f.length; i++, offset += 2) {
        const s = Math.max(-1, Math.min(1, f[i]));
        view.setInt16(offset, s < 0 ? s * 0x8000 : s * 0x7FFF, true);
      }
    }

    return new Blob([view], { type: 'audio/wav' });
  }
}
