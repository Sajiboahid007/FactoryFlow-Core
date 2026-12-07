import { Routes } from '@angular/router';
import { ConsolePage } from './features/console/console.page';

export const routes: Routes = [
  { path: '', component: ConsolePage },
  { path: ':junctionId', component: ConsolePage },
];
