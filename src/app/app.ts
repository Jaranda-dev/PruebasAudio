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

  // Inicia/detiene la reproducción en streaming del audio que llega por socket
  startListening() {
    if (this.isListening()) {
      // Detener escucha
      this.isListening.set(false);
      if (this.audioSub) {
        this.audioSub.unsubscribe();
        this.audioSub = null;
      }
      if (this.sourceBuffer) {
        try {
          // No hay API directa para remover SourceBuffer fácilmente, intentamos cerrar
          if (this.mediaSource && this.mediaSource.readyState === 'open') {
            try { this.mediaSource.endOfStream(); } catch (e) {}
          }
        } catch (e) {}
        this.sourceBuffer = null;
      }
      if (this.mediaSource) {
        try { URL.revokeObjectURL((this.streamAudio?.nativeElement as HTMLAudioElement).src); } catch (e) {}
        this.mediaSource = null;
      }
      this.audioQueue = [];
      return;
    }

    // Empezar la escucha: usamos MediaSource para anexar segmentos webm/opus
    this.isListening.set(true);
    this.collectedChunks = [];
    this.audioQueue = [];

    console.log('[App] startListening: creating MediaSource');
    this.mediaSource = new MediaSource();
    const audioEl = this.streamAudio?.nativeElement;
    if (!audioEl) {
      console.warn('Audio element not found for streaming');
      return;
    }
    audioEl.preload = 'auto';
    audioEl.src = URL.createObjectURL(this.mediaSource);
    // Intentar reproducir; si está bloqueado, el usuario inició con botón.
    audioEl.play().catch(() => {});

    const mime = 'audio/webm; codecs="opus"';

    const ensureAppend = (buf: Uint8Array) => {
      console.log('[App] ensureAppend called, mediaSourceState=', this.mediaSource?.readyState, 'sourceBufferExists=', !!this.sourceBuffer, 'queueLen=', this.audioQueue.length, 'bufBytes=', buf.byteLength);
      // If sourceBuffer exists and mediaSource is open, try to append or enqueue if updating
      if (this.sourceBuffer && this.mediaSource && this.mediaSource.readyState === 'open') {
        if (!this.sourceBuffer.updating) {
          try {
            this.sourceBuffer.appendBuffer(buf as unknown as BufferSource);
            return;
          } catch (e: any) {
            console.error('appendBuffer failed, enqueueing', e);
            // If the SourceBuffer was removed from the MediaSource, fall through to recreate flow
            if (e && e.name && e.name.indexOf('InvalidStateError') >= 0) {
              // will recreate below
            } else {
              this.audioQueue.push(buf);
              return;
            }
          }
        } else {
          // currently updating, just enqueue
          this.audioQueue.push(buf);
          return;
        }
      }

      // If we reach here, sourceBuffer isn't available or append failed because it was removed.
      this.audioQueue.push(buf);
      try {
        // Recreate media source and source buffer to continue streaming
        this.recreateMediaSource(this.streamAudio!.nativeElement, mime);
      } catch (err) {
        console.error('Failed to recreate media source', err);
      }
    };

    this.mediaSource.addEventListener('sourceopen', () => {
      try {
        this.sourceBuffer = this.mediaSource!.addSourceBuffer(mime);
      } catch (err) {
        console.error('Could not create SourceBuffer with mime', mime, err);
        this.isListening.set(false);
        return;
      }

      this.sourceBuffer.addEventListener('updateend', () => {
        console.log('[App] sourceBuffer updateend, queueLen=', this.audioQueue.length, 'updating=', this.sourceBuffer?.updating);
        if (this.audioQueue.length > 0 && this.sourceBuffer && !this.sourceBuffer.updating) {
          const next = this.audioQueue.shift()!;
          try { this.sourceBuffer.appendBuffer(next as unknown as BufferSource); console.log('[App] appended queued buffer, remaining queue=', this.audioQueue.length); } catch (e) { console.error(e); }
        }
      });

      // If there were queued buffers before sourceopen, flush one to start
      if (this.audioQueue.length > 0 && this.sourceBuffer && !this.sourceBuffer.updating) {
        const first = this.audioQueue.shift()!;
        try { this.sourceBuffer.appendBuffer(first as unknown as BufferSource); } catch (e) { console.error(e); }
      }
    });

    // Suscribimos al socket para recibir ArrayBuffer chunks
    this.audioSub = this.socketService.getAudio().subscribe((arrayBuffer: ArrayBuffer) => {
      try {
        // Guardamos el chunk para poder crear un solo Blob más tarde
        this.collectedChunks.push(arrayBuffer.slice(0));

        const uint8 = new Uint8Array(arrayBuffer);
        console.log('[App] incoming chunk bytes=', uint8.byteLength);
        ensureAppend(uint8);
      } catch (err) {
        console.error('Error handling incoming chunk', err);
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
    const blob = new Blob(this.collectedChunks, { type: 'audio/webm' });
    const url = URL.createObjectURL(blob);
    // Reutilizamos recordedAudioUrl para el enlace de descarga
    this.recordedAudioUrl.set(url);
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