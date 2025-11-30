import { ApplicationConfig, importProvidersFrom, provideBrowserGlobalErrorListeners, provideZonelessChangeDetection } from '@angular/core';
import { provideRouter } from '@angular/router';

import { routes } from './app.routes';

// Importaciones para Socket.IO
import { SocketIoModule, SocketIoConfig } from 'ngx-socket-io';

// URL de tu servidor de Socket.IO
const config: SocketIoConfig = { url: 'https://vkf1xfcn-3333.usw3.devtunnels.ms', options: {} };

export const appConfig: ApplicationConfig = {
  providers: [
    provideBrowserGlobalErrorListeners(),
    provideZonelessChangeDetection(),
    provideRouter(routes),
    importProvidersFrom(SocketIoModule.forRoot(config))
  ]
};
