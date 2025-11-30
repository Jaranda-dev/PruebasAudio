import { Component, signal, ViewChild, ElementRef, OnInit } from '@angular/core';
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
  private stream: MediaStream | null = null;
  private mediaRecorder: MediaRecorder | null = null;
  private audioChunks: Blob[] = [];
  private watchId: number | null = null;
 // <<-- NUEVA SEÑAL PARA EL AUDIO RECIBIDO -->>
  receivedAudioUrl = signal<string | null>(null);
  ngOnInit() {
    // Suscripción a mensajes de texto (existente)
    this.socketService.getMessage().subscribe((message: string) => {
      console.log('Received message:', message)
      this.messages.update(messages => [...messages, message]);
    });

    // <<-- NUEVA SUSCRIPCIÓN PARA EL AUDIO -->>
    this.socketService.getAudio().subscribe((audioBlob: Blob) => {
      console.log('Audio blob received from another client');
      // Creamos una URL para poder reproducir el audio recibido
      const audioUrl = URL.createObjectURL(audioBlob);
      this.receivedAudioUrl.set(audioUrl);
    });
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
          this.audioChunks.push(event.data);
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

        this.mediaRecorder.start();
        this.microphoneStatus.set('Recording... Click to stop');
      } catch (err) {
        console.error('Error accessing microphone:', err);
        this.microphoneStatus.set('Error accessing microphone');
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