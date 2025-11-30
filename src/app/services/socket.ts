import { Injectable } from '@angular/core';
import { Socket } from 'ngx-socket-io';
import { Observable } from 'rxjs';

@Injectable({
  providedIn: 'root'
})
export class SocketService {

  constructor(private socket: Socket) { }

  // Emitir un evento al servidor
  sendMessage(msg: string): void {
    this.socket.emit('ping', msg);
  }

  // Escuchar un evento del servidor
  getMessage(): Observable<string> {
    return this.socket.fromEvent<string>('pong');
  }

  // Ejemplo para escuchar otro evento
  getNewUser(): Observable<any> {
    return this.socket.fromEvent<any>('newUser');
  }

  // Desconectarse del socket
  disconnect(): void {
    this.socket.disconnect();
  }

  // <<-- NUEVO MÉTODO PARA ENVIAR AUDIO -->>
  sendAudio(audioBlob: Blob) {
    // Socket.IO puede enviar datos binarios directamente
    this.socket.emit('audio-chunk', audioBlob);
  }

  // <<-- NUEVO MÉTODO PARA RECIBIR AUDIO -->>
  getAudio(): Observable<Blob> {
    return new Observable(observer => {
      this.socket.on('audio-chunk-received', (audioData: ArrayBuffer) => {
        console.log('audios')
        // El backend lo enviará como ArrayBuffer, lo convertimos a Blob
        const audioBlob = new Blob([audioData], { type: 'audio/webm' });
        observer.next(audioBlob);
      });
    });
  }

}