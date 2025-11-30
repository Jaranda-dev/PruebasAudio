import { Component } from '@angular/core';
import { SocketService } from '../services/socket';
import { CommonModule } from '@angular/common';

@Component({
  selector: 'app-send',
  standalone: true,
  imports: [CommonModule],
  templateUrl: './send.html',
  styleUrl: './send.css'
})
export class Send {
  private streamingContext: AudioContext | null = null;
  private streamingProcessor: ScriptProcessorNode | null = null;
  private streamingSourceNode: MediaStreamAudioSourceNode | null = null;
  private streamingStream: MediaStream | null = null;
  isStreaming = false;

  constructor(private socketService: SocketService) {}

  async toggleStream() {
    if (this.isStreaming) {
      this.stopStreaming();
    } else {
      await this.startStreaming();
    }
  }

  private async startStreaming() {
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      this.streamingStream = stream;
      const AudioCtx = (window as any).AudioContext || (window as any).webkitAudioContext;
      this.streamingContext = new AudioCtx();
      const ctx = this.streamingContext;
      if (!ctx) throw new Error('AudioContext unavailable');

      const source = ctx.createMediaStreamSource(stream);
      this.streamingSourceNode = source;

      const bufferSize = 4096;
      const processor = (ctx.createScriptProcessor as any)(bufferSize, 1, 1) as ScriptProcessorNode;
      this.streamingProcessor = processor;

      processor.onaudioprocess = (evt: AudioProcessingEvent) => {
        try {
          const input = evt.inputBuffer.getChannelData(0);
          const copy = new Float32Array(input.length);
          copy.set(input);
          // send Float32 PCM as ArrayBuffer
          this.socketService.sendAudioBuffer(copy.buffer);
        } catch (err) {
          console.error('Error in onaudioprocess', err);
        }
      };

      source.connect(processor);
      // Keep context alive; do not connect processor to destination to avoid echo
      processor.connect(ctx.destination);
      this.isStreaming = true;
      console.log('[Send] started streaming');
    } catch (err) {
      console.error('[Send] startStreaming error', err);
    }
  }

  private stopStreaming() {
    try {
      if (this.streamingProcessor) {
        this.streamingProcessor.disconnect();
        this.streamingProcessor.onaudioprocess = null;
        this.streamingProcessor = null;
      }
      if (this.streamingSourceNode) {
        try { this.streamingSourceNode.disconnect(); } catch (e) {}
        this.streamingSourceNode = null;
      }
      if (this.streamingStream) {
        this.streamingStream.getTracks().forEach(t => t.stop());
        this.streamingStream = null;
      }
      if (this.streamingContext) {
        try { this.streamingContext.close(); } catch (e) {}
        this.streamingContext = null;
      }
    } catch (e) { console.warn('[Send] stopStreaming error', e); }
    this.isStreaming = false;
    console.log('[Send] stopped streaming');
  }
}
