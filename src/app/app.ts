import { Component, signal, ViewChild, ElementRef, OnInit } from '@angular/core';
import { Subscription } from 'rxjs';
import { RouterOutlet } from '@angular/router';
import { SocketService } from './services/socket';

@Component({
  selector: 'app-root',
  standalone: true,
  imports: [RouterOutlet],
  templateUrl: './app.html',
  styleUrl: './app.css'
})
export class App implements OnInit {
  constructor(private socketService: SocketService) {}

  protected readonly title = signal('sandboxSen');
  microphoneStatus = signal('Click to record');
  recordedAudioUrl = signal<string | null>(null);
  // Señal para saber si estamos transmitiendo (emisor)
  isStreaming = signal(false);
  currentPosition = signal<string | null>(null);
  isCameraOn = signal(false);
  photoUrl = signal<string | null>(null);
  cameraStatus = signal('');
  messages = signal<string[]>([]);

  @ViewChild('videoElement') videoElement?: ElementRef<HTMLVideoElement>;
  @ViewChild('streamAudio') streamAudio?: ElementRef<HTMLAudioElement>;
  private stream: MediaStream | null = null;
  private mediaRecorder: MediaRecorder | null = null;
  private audioChunks: Blob[] = [];
  private watchId: number | null = null;
 // <<-- NUEVA SEÑAL PARA EL AUDIO RECIBIDO -->>
  receivedAudioUrl = signal<string | null>(null);
  // Señal para saber si estamos escuchando en streaming
  isListening = signal(false);

  // MediaSource / SourceBuffer para reproducir audio a medida que llega
  private mediaSource: MediaSource | null = null;
  private sourceBuffer: SourceBuffer | null = null;
  private audioQueue: Uint8Array[] = [];
  private audioSub: Subscription | null = null;
  // WebAudio-based streaming
  private audioContext: AudioContext | null = null;
  private collectedChunks: ArrayBuffer[] = [];
  // Tiempo en el que se ha programado el último buffer (en audioContext.currentTime)
  private scheduledTime = 0;
  // Streaming capture nodes
  private streamingContext: AudioContext | null = null;
  private streamingProcessor: ScriptProcessorNode | null = null;
  private streamingSourceNode: MediaStreamAudioSourceNode | null = null;
  private streamingStream: MediaStream | null = null;
  ngOnInit() {
    // Suscripción a mensajes de texto (existente)
    this.socketService.getMessage().subscribe((message: string) => {
      console.log('Received message:', message)
      this.messages.update(messages => [...messages, message]);
    });

    // <<-- NUEVA SUSCRIPCIÓN PARA EL AUDIO -->>
    // Ahora el streaming se inicia cuando el usuario pulsa "Start Listening"
    // y la suscripción se maneja en `startListening()`.
  }

  // Fallback playback: create a temporary Audio element from the ArrayBuffer chunk
  private fallbackPlayChunk(arrayBuffer: ArrayBuffer) {
    try {
      const blob = new Blob([arrayBuffer], { type: 'audio/webm' });
      const url = URL.createObjectURL(blob);
      const tempAudio = new Audio();
      tempAudio.src = url;
      tempAudio.autoplay = true;
      tempAudio.play().catch(err => console.warn('tempAudio.play() rejected', err));
      // Revoke URL after playback ends (or after a timeout as a safety)
      const cleanup = () => { try { URL.revokeObjectURL(url); } catch (e) {}; try { tempAudio.remove(); } catch(e){} };
      tempAudio.addEventListener('ended', cleanup);
      setTimeout(cleanup, 30_000);
      console.log('[App] fallbackPlayChunk started, bytes=', arrayBuffer.byteLength);
    } catch (err) {
      console.error('fallbackPlayChunk error', err);
    }
  }

  sendMessage() {
    console.log('Sending "ping" to server');
    this.socketService.sendMessage('ping');
  }

  async toggleMicrophone() {
    if (this.mediaRecorder && this.mediaRecorder.state === 'recording') {
      this.mediaRecorder.stop();
      this.microphoneStatus.set('Click to record');
    } else {
      this.recordedAudioUrl.set(null); // Reset previous recording
      try {
        const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
        this.mediaRecorder = new MediaRecorder(stream);
        this.mediaRecorder.ondataavailable = event => {
          // Push chunk for local merge and send it immediately as ArrayBuffer for streaming
          const blobChunk = event.data as Blob;
          this.audioChunks.push(blobChunk);
          // Convert to ArrayBuffer and send via socket for streaming
          blobChunk.arrayBuffer().then(ab => {
            try { this.socketService.sendAudioBuffer(ab); } catch (e) { console.error('Error sending audio buffer', e); }
          }).catch(err => console.error('Error reading blob chunk', err));
        };
        
        // MODIFICACIÓN CLAVE AQUÍ
        this.mediaRecorder.onstop = () => {
          const audioBlob = new Blob(this.audioChunks, { type: 'audio/webm' }); // webm es más común para streaming
          const audioUrl = URL.createObjectURL(audioBlob);
          this.recordedAudioUrl.set(audioUrl); // Mantenemos la reproducción local

          // <<-- AÑADIR ESTA LÍNEA -->>
          // Enviamos el blob de audio a través del servicio de socket
          this.socketService.sendAudio(audioBlob);

          this.audioChunks = [];
          stream.getTracks().forEach(track => track.stop());
        };

        // Start MediaRecorder with timeslice to get periodic dataavailable events (every 1000ms)
        this.mediaRecorder.start(1000);
        this.microphoneStatus.set('Recording... Click to stop');
      } catch (err) {
        console.error('Error accessing microphone:', err);
        this.microphoneStatus.set('Error accessing microphone');
      }
    }
  }

  // Inicia/detiene el envío de audio PCM (streaming) cada ~bufferSize samples
  async startStreamingCapture() {
    if (this.isStreaming()) {
      // stop
      this.isStreaming.set(false);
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
      } catch (e) { console.warn('Error stopping streaming capture', e); }
      return;
    }

    // start
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      this.streamingStream = stream;
      const AudioCtx = (window as any).AudioContext || (window as any).webkitAudioContext;
      this.streamingContext = new AudioCtx();
      const ctx = this.streamingContext;
      if (!ctx) {
        console.error('AudioContext not available for streaming');
        return;
      }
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
          // Store for download (as ArrayBuffer)
          this.collectedChunks.push(copy.buffer.slice(0));
          // Send as raw Float32 PCM
          try { this.socketService.sendAudioBuffer(copy.buffer); } catch (e) { console.error('Error sending PCM chunk', e); }
        } catch (err) {
          console.error('Error in onaudioprocess', err);
        }
      };

      source.connect(processor);
      // Do not connect processor to destination to avoid local playback echo
      if (this.streamingContext) {
        processor.connect(this.streamingContext.destination);
      }
      this.isStreaming.set(true);
      console.log('[App] started streaming capture');
    } catch (err) {
      console.error('Error starting streaming capture', err);
    }
  }

  // Inicia/detiene la reproducción en streaming del audio que llega por socket
  startListening() {
    if (this.isListening()) {
      // Detener escucha
      this.isListening.set(false);
      if (this.audioSub) {
        this.audioSub.unsubscribe();
        this.audioSub = null;
      }
      this.scheduledTime = 0;
      return;
    }

    // Empezar la escucha: usar WebAudio para reproducir PCM Float32 que llega por socket
    this.isListening.set(true);
    this.collectedChunks = [];
    this.scheduledTime = 0;

    const AudioCtx = (window as any).AudioContext || (window as any).webkitAudioContext;
    if (!this.audioContext) {
      this.audioContext = new AudioCtx();
    } else if (this.audioContext.state === 'suspended') {
      this.audioContext.resume().catch(() => {});
    }

    // Small initial latency to schedule buffers
    if (!this.audioContext) {
      console.error('AudioContext not initialized for listening');
      return;
    }
    this.scheduledTime = this.audioContext.currentTime + 0.1;

    this.audioSub = this.socketService.getAudio().subscribe((arrayBuffer: ArrayBuffer) => {
      try {
        // The sender sends Float32 PCM frames
        const float32 = new Float32Array(arrayBuffer);
        // Save chunk for merged download
        this.collectedChunks.push(arrayBuffer.slice(0));

        if (!this.audioContext) return;
        const actx = this.audioContext;
        const buffer = actx.createBuffer(1, float32.length, actx.sampleRate);
        buffer.getChannelData(0).set(float32);

        const src = actx.createBufferSource();
        src.buffer = buffer;
        src.connect(actx.destination);

        // Ensure scheduledTime is in the future
        if (this.scheduledTime < actx.currentTime) {
          this.scheduledTime = actx.currentTime + 0.05;
        }

        src.start(this.scheduledTime);
        this.scheduledTime += buffer.duration;
        src.onended = () => { try { src.disconnect(); } catch (e) {} };
      } catch (err) {
        console.error('Error playing PCM chunk', err);
      }
    });
  }

  // Recrea MediaSource y SourceBuffer, y conecta los listeners necesarios.
  private recreateMediaSource(audioEl: HTMLAudioElement, mime: string) {
    try {
      // Clean previous mediaSource and object URL if any
      if (this.mediaSource) {
        try {
          if (this.mediaSource.readyState === 'open') {
            try { this.mediaSource.endOfStream(); } catch (e) {}
          }
        } catch (e) {}
        try { URL.revokeObjectURL(audioEl.src); } catch (e) {}
      }
    } catch (e) {
      console.warn('Error cleaning previous mediaSource', e);
    }

    this.mediaSource = new MediaSource();
    audioEl.src = URL.createObjectURL(this.mediaSource);
    this.mediaSource.addEventListener('sourceopen', () => {
      try {
        this.sourceBuffer = this.mediaSource!.addSourceBuffer(mime);
      } catch (err) {
        console.error('Could not create SourceBuffer with mime on recreate', mime, err);
        this.isListening.set(false);
        return;
      }

      this.sourceBuffer.addEventListener('updateend', () => {
        if (this.audioQueue.length > 0 && this.sourceBuffer && !this.sourceBuffer.updating) {
          const next = this.audioQueue.shift()!;
          try { this.sourceBuffer.appendBuffer(next as unknown as BufferSource); } catch (e) { console.error(e); }
        }
      });

      // Flush first queued buffer if present
      if (this.audioQueue.length > 0 && this.sourceBuffer && !this.sourceBuffer.updating) {
        const first = this.audioQueue.shift()!;
        try { this.sourceBuffer.appendBuffer(first as unknown as BufferSource); } catch (e) { console.error(e); }
      }
    });
  }

  // Descargar todos los chunks recibidos como un solo archivo (webm)
  downloadMergedAudio() {
    if (!this.collectedChunks || this.collectedChunks.length === 0) return;
    // Assuming collectedChunks are Float32 PCM ArrayBuffers, create WAV
    try {
      const wavBlob = this.mergeFloat32ToWav(this.collectedChunks, this.audioContext ? this.audioContext.sampleRate : 48000);
      const url = URL.createObjectURL(wavBlob);
      this.recordedAudioUrl.set(url);
    } catch (e) {
      console.error('Error creating WAV blob', e);
    }
  }

  // Merge Float32 ArrayBuffers into a WAV Blob (mono)
  private mergeFloat32ToWav(buffers: ArrayBuffer[], sampleRate: number) {
    // Calculate total length
    let totalSamples = 0;
    const floatArrays: Float32Array[] = [];
    for (const ab of buffers) {
      const f = new Float32Array(ab);
      floatArrays.push(f);
      totalSamples += f.length;
    }

    const buffer = new ArrayBuffer(44 + totalSamples * 2); // 16-bit PCM
    const view = new DataView(buffer);

    /* RIFF identifier */ writeString(view, 0, 'RIFF');
    /* file length */ view.setUint32(4, 36 + totalSamples * 2, true);
    /* RIFF type */ writeString(view, 8, 'WAVE');
    /* format chunk identifier */ writeString(view, 12, 'fmt ');
    /* format chunk length */ view.setUint32(16, 16, true);
    /* sample format (raw) */ view.setUint16(20, 1, true);
    /* channel count */ view.setUint16(22, 1, true);
    /* sample rate */ view.setUint32(24, sampleRate, true);
    /* byte rate (sampleRate * blockAlign) */ view.setUint32(28, sampleRate * 2, true);
    /* block align (channel count * bytes per sample) */ view.setUint16(32, 2, true);
    /* bits per sample */ view.setUint16(34, 16, true);
    /* data chunk identifier */ writeString(view, 36, 'data');
    /* data chunk length */ view.setUint32(40, totalSamples * 2, true);

    // Write PCM samples
    let offset = 44;
    for (const f of floatArrays) {
      for (let i = 0; i < f.length; i++, offset += 2) {
        const s = Math.max(-1, Math.min(1, f[i]));
        view.setInt16(offset, s < 0 ? s * 0x8000 : s * 0x7FFF, true);
      }
    }

    return new Blob([view], { type: 'audio/wav' });

    function writeString(dataview: DataView, offset: number, str: string) {
      for (let i = 0; i < str.length; i++) {
        dataview.setUint8(offset + i, str.charCodeAt(i));
      }
    }
  }

  startWatchingPosition() {
    if (this.watchId) {
      navigator.geolocation.clearWatch(this.watchId);
      this.watchId = null;
      this.currentPosition.set('Location tracking stopped.');
      return;
    }

    if ('geolocation' in navigator) {
      this.watchId = navigator.geolocation.watchPosition(
        (position) => {
          const { latitude, longitude } = position.coords;
          this.currentPosition.set(`Lat: ${latitude.toFixed(4)}, Lon: ${longitude.toFixed(4)}`);
        },
        (error) => {
          let errorMessage = 'Error getting location: ';
          switch (error.code) {
            case error.PERMISSION_DENIED:
              errorMessage += 'User denied the request for Geolocation.';
              break;
            case error.POSITION_UNAVAILABLE:
              errorMessage += 'Location information is unavailable.';
              break;
            case error.TIMEOUT:
              errorMessage += 'The request to get user location timed out.';
              break;
            default:
              errorMessage += 'An unknown error occurred.';
              break;
          }
          this.currentPosition.set(errorMessage);
        },
        {
          enableHighAccuracy: true,
          timeout: 10000,
          maximumAge: 0
        }
      );
    } else {
      this.currentPosition.set('Geolocation is not supported by this browser.');
    }
  }

  async toggleCamera() {
    this.cameraStatus.set('');
    if (this.isCameraOn()) {
      this.stopCamera();
    } else {
      this.startCamera();
    }
  }

  private async startCamera() {
  this.photoUrl.set(null);
  this.cameraStatus.set('Accessing camera...');

  try {
    this.stream = await navigator.mediaDevices.getUserMedia({ video: true });
    this.isCameraOn.set(true);
    this.cameraStatus.set('');

    // Espera a que el @if renderice el video en el DOM
    await new Promise(resolve => setTimeout(resolve, 100));

    if (this.videoElement?.nativeElement) {
      const video = this.videoElement.nativeElement;
      video.srcObject = this.stream;
      await video.play();
    }
  } catch (err) {
    console.error('Error accessing camera:', err);
    this.cameraStatus.set('Error accessing camera. Please check permissions.');
  }
}

  private stopCamera() {
    if (this.stream) {
      this.stream.getTracks().forEach(track => track.stop());
      this.isCameraOn.set(false);
      this.stream = null;
      this.cameraStatus.set('');
    }
  }

  takePhoto() {
    if (this.videoElement) {
      const video = this.videoElement.nativeElement;
      const canvas = document.createElement('canvas');
      canvas.width = video.videoWidth;
      canvas.height = video.videoHeight;
      const context = canvas.getContext('2d');
      if (context) {
        context.drawImage(video, 0, 0, canvas.width, canvas.height);
        this.photoUrl.set(canvas.toDataURL('image/png'));
        this.stopCamera(); // Stop camera after taking photo
      }
    }
  }
}