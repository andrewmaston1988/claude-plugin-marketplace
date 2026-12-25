import { Component } from '@angular/core';
import { ShellComponent } from './shell/shell.component';

@Component({
  selector: 'swarm-root',
  imports: [ShellComponent],
  templateUrl: './app.component.html',
})
export class AppComponent {}
