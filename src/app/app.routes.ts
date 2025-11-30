import { Routes } from '@angular/router';
import { Send } from './send/send';
import { Listen } from './listen/listen';

export const routes: Routes = [
	{ path: 'send', component: Send },
	{ path: 'listen', component: Listen },
	{ path: '', redirectTo: 'listen', pathMatch: 'full' }
];
