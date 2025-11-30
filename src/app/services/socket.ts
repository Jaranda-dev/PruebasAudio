import { Injectable } from '@angular/core';
import { Socket } from 'ngx-socket-io';
import { Observable } from 'rxjs';

@Injectable({
  providedIn: 'root'
})
export class SocketService {

  constructor(private socket: Socket) { 
    // expose socket for debug/testing
    try { (window as any).__socket = this.socket; console.log('[SocketService] socket exposed to window.__socket'); } catch(e){}
  }


  // DEBUG HELPER: expose socket on window so you can emit events from console for testing
  constructorDebug() {
    try {
      (window as any).__socket = this.socket;
      console.log('Socket exposed to window.__socket for debug');
    } catch (e) {}
  }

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

  // Enviar ArrayBuffer (chunk) directamente para streaming
  sendAudioBuffer(arrayBuffer: ArrayBuffer) {
    this.socket.emit('audio-chunk', arrayBuffer);
  }

  // Método para recibir audio en trozos (ArrayBuffer) para streaming
  getAudio(): Observable<ArrayBuffer> {
    return new Observable(observer => {
      this.socket.on('audio-chunk-received', async (audioData: any) => {
        try {
          if (audioData instanceof ArrayBuffer) {
            console.log('[SocketService] received ArrayBuffer chunk, bytes=', audioData.byteLength);
            observer.next(audioData as ArrayBuffer);
          } else if (audioData && audioData.buffer instanceof ArrayBuffer) {
            // Could be a typed array
            const ab = audioData.buffer as ArrayBuffer;
            console.log('[SocketService] received typed array chunk, bytes=', ab.byteLength);
            observer.next(ab);
          } else if (audioData instanceof Blob) {
            console.log('[SocketService] received Blob chunk, size=', audioData.size);
            const ab = await audioData.arrayBuffer();
            observer.next(ab);
          } else if (audioData && typeof audioData === 'object' && audioData.data) {
            // Sometimes socket.io wraps binary in { data: ... }
            const maybe = audioData.data;
            if (maybe instanceof ArrayBuffer) {
              console.log('[SocketService] received wrapped ArrayBuffer, bytes=', maybe.byteLength);
              observer.next(maybe);
            } else if (maybe instanceof Blob) {
              console.log('[SocketService] received wrapped Blob, size=', maybe.size);
              const ab = await maybe.arrayBuffer();
              observer.next(ab);
            } else {
              console.warn('[SocketService] received unknown audioData shape', audioData);
            }
          } else {
            console.warn('[SocketService] received unsupported audioData type', audioData);
          }
        } catch (err) {
          console.error('[SocketService] error handling incoming audioData', err);
        }
      });
    });
  }

}