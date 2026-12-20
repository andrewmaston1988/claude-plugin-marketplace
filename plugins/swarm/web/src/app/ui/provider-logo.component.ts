import { ChangeDetectionStrategy, Component, computed, inject, input } from '@angular/core';
import { DomSanitizer, SafeHtml } from '@angular/platform-browser';
import { PROVIDER_KEY } from '../core/live/live-math';

const DISCS: Record<string, { disc: string; ring: string; mark?: string }> = {
  claude: { disc: '#D97757', ring: '#b75e42', mark: '#fff' },
  codex: { disc: '#10A37F', ring: '#087f64', mark: '#fff' },
  cursor: { disc: '#1b1a18', ring: '#393836' },
  ollama: { disc: '#fff', ring: '#d4d4d4', mark: '#000' },
  antigravity: { disc: '#1a2b4d', ring: '#4285F4' },
};

const RAW_MARKS: Record<string, string> = {
  claude: `<g transform="translate(24 23.6) scale(.8125)"><path fill="#D97757" d="m50.228 170.321 50.357-28.257.843-2.463-.843-1.361h-2.462l-8.426-.518-28.775-.778-24.952-1.037-24.175-1.296-6.092-1.297L0 125.796l.583-3.759 5.12-3.434 7.324.648 16.202 1.101 24.304 1.685 17.629 1.037 26.118 2.722h4.148l.583-1.685-1.426-1.037-1.101-1.037-25.147-17.045-27.22-18.017-14.258-10.37-7.713-5.25-3.888-4.925-1.685-10.758 7-7.713 9.397.649 2.398.648 9.527 7.323 20.35 15.75L94.817 91.9l3.889 3.24 1.555-1.102.195-.777-1.75-2.917-14.453-26.118-15.425-26.572-6.87-11.018-1.814-6.61c-.648-2.723-1.102-4.991-1.102-7.778l7.972-10.823L71.42 0 82.05 1.426l4.472 3.888 6.61 15.101 10.694 23.786 16.591 32.34 4.861 9.592 2.592 8.879.973 2.722h1.685v-1.556l1.36-18.211 2.528-22.36 2.463-28.776.843-8.1 4.018-9.722 7.971-5.25 6.222 2.981 5.12 7.324-.713 4.73-3.046 19.768-5.962 30.98-3.889 20.739h2.268l2.593-2.593 10.499-13.934 17.628-22.036 7.778-8.749 9.073-9.657 5.833-4.601h11.018l8.1 12.055-3.628 12.443-11.342 14.388-9.398 12.184-13.48 18.147-8.426 14.518.778 1.166 2.01-.194 30.46-6.481 16.462-2.982 19.637-3.37 8.88 4.148.971 4.213-3.5 8.62-20.998 5.184-24.628 4.926-36.682 8.685-.454.324.519.648 16.526 1.555 7.065.389h17.304l32.21 2.398 8.426 5.574 5.055 6.805-.843 5.184-12.962 6.611-17.498-4.148-40.83-9.721-14-3.5h-1.944v1.167l11.666 11.406 21.387 19.314 26.767 24.887 1.36 6.157-3.434 4.86-3.63-.518-23.526-17.693-9.073-7.972-20.545-17.304h-1.36v1.814l4.73 6.935 25.017 37.59 1.296 11.536-1.814 3.76-6.481 2.268-7.13-1.297-14.647-20.544-15.1-23.138-12.185-20.739-1.49.843-7.194 77.448-3.37 3.953-7.778 2.981-6.48-4.925-3.436-7.972 3.435-15.749 4.148-20.544 3.37-16.333 3.046-20.285 1.815-6.74-.13-.454-1.49.194-15.295 20.999-23.267 31.433-18.406 19.702-4.407 1.75-7.648-3.954.713-7.064 4.277-6.286 25.47-32.405 15.36-20.092 9.917-11.6-.065-1.686h-.583L44.07 198.125l-12.055 1.555-5.185-4.86.648-7.972 2.463-2.593 20.35-13.999-.064.065Z"/></g>`,
  codex: `<g transform="translate(28 28) scale(8.333333)" fill="#000"><path d="M22.2819 9.8211a5.9847 5.9847 0 0 0-.5157-4.9108 6.0462 6.0462 0 0 0-6.5098-2.9A6.0651 6.0651 0 0 0 4.9807 4.1818a5.9847 5.9847 0 0 0-3.9977 2.9 6.0462 6.0462 0 0 0 .7427 7.0966 5.98 5.98 0 0 0 .511 4.9107 6.051 6.051 0 0 0 6.5146 2.9001A5.9847 5.9847 0 0 0 13.2599 24a6.0557 6.0557 0 0 0 5.7718-4.2058 5.9894 5.9894 0 0 0 3.9977-2.9001 6.0557 6.0557 0 0 0-.7475-7.0729zm-9.022 12.6081a4.4755 4.4755 0 0 1-2.8764-1.0408l.1419-.0804 4.7783-2.7582a.7948.7948 0 0 0 .3927-.6813v-6.7369l2.02 1.1686a.071.071 0 0 1 .038.052v5.5826a4.504 4.504 0 0 1-4.4945 4.4944zm-9.6607-4.1254a4.4708 4.4708 0 0 1-.5346-3.0137l.142.0852 4.783 2.7582a.7712.7712 0 0 0 .7806 0l5.8428-3.3685v2.3324a.0804.0804 0 0 1-.0332.0615L9.74 19.9502a4.4992 4.4992 0 0 1-6.1408-1.6464zM2.3408 7.8956a4.485 4.485 0 0 1 2.3655-1.9728V11.6a.7664.7664 0 0 0 .3879.6765l5.8144 3.3543-2.0201 1.1685a.0757.0757 0 0 1-.071 0l-4.8303-2.7865A4.504 4.504 0 0 1 2.3408 7.872zm16.5963 3.8558L13.1038 8.364 15.1192 7.2a.0757.0757 0 0 1 .071 0l4.8303 2.7913a4.4944 4.4944 0 0 1-.6765 8.1042v-5.6772a.79.79 0 0 0-.407-.667zm2.0107-3.0231-.142-.0852-4.7735-2.7818a.7759.7759 0 0 0-.7854 0L9.409 9.2297V6.8974a.0662.0662 0 0 1 .0284-.0615l4.8303-2.7866a4.4992 4.4992 0 0 1 6.6802 4.66zM8.3065 12.863l-2.02-1.1638a.0804.0804 0 0 1-.038-.0567V6.0742a4.4992 4.4992 0 0 1 7.3757-3.4537l-.142.0805L8.704 5.459a.7948.7948 0 0 0-.3927.6813zm1.0976-2.3654 2.602-1.4998 2.6069 1.4998v2.9994l-2.5974 1.4997-2.6067-1.4997Z"/></g>`,
  cursor: `<g transform="translate(128 128) scale(1.15) translate(-128 -128)"><path d="M128 38 50 83 128 83Z" fill="#454545"/><path d="M128 38 206 83 128 83Z" fill="#606060"/><path d="M50 83 50 173 128 128Z" fill="#575757"/><path d="M50 173 128 218 128 128Z" fill="#999999"/><path d="M206 83 206 173 167 150Z" fill="#4c4c4c"/><path d="M206 173 128 218 167 150Z" fill="#777777"/><path d="M50 83 206 83 128 128Z" fill="#eeeeee"/><path d="M128 128 206 83 128 218Z" fill="#c6c6c6"/></g>`,
  ollama: `<g transform="translate(13 13) scale(3.833333)" fill="#000"><path fill-rule="evenodd" d="M25.2 14.9c2.7-1.5 6.4-2 9.7 0 .7-8.8 9.7-11 8.4 4.6c5 3.8 4.1 10.8 2.2 13 2.2 4.1 1.6 8-.2 11.3a13 13 0 0 1 .9 7.1c-.3 1.6-2.7 1.2-2.6-.4.3-2 0-4.1-1-6.2-.2-.4-.2-1 .1-1.3 1-1.5 3-5.4 0-10-.4-.6-.2-1.4.4-1.8.8-.5 1.9-3 1-6.2-1.3-4.2-5-4.7-7-4.5-.6 0-1-.3-1.3-.8-2.6-5.6-10.2-3.8-11.6-.1-.2.5-.7.8-1.2.8-2.5 0-6 .7-7.1 4.6-.8 3 .3 5.7 1 6.3.5.4.6 1 .3 1.6-.8 1.2-2.8 6.2.1 9.9.3.5.4 1 .2 1.5-1.2 2.4-1.5 4.5-1.1 6 .3 1.7-2.2 2.3-2.6.7a12 12 0 0 1 1-7.1c-3.1-4.8-.9-10.2-.3-11.5-2.1-3-2.4-9.7 2.3-13-1.3-15.3 7.6-13.6 8.4-4.5M30 26.4c4 0 7 2.8 7 5.6 0 7-14.1 6.6-14.1 0 0-2.8 3.2-5.6 7.1-5.6M24.8 32c0 4.4 10.3 4.5 10.3 0 0-1.8-2-3.8-5-3.8-2.9 0-5.3 2-5.3 3.8zm6.5-.4-.6.4v1c0 1-1.5 1-1.5 0v-1l-.6-.4c-.6-.6.3-1.7 1-1.1l.4.3.4-.3c.8-.5 1.7.5.9 1.1zm-10.4-21c-2 .9-1.6 6.9-1.5 7.7.9-.3 1.8-.4 2.8-.5 1-1.9 0-6.4-1.3-7.2zm16.9 7.3c1 0 2 .1 3 .4 0-.9.5-7-1.5-7.7-1.2.3-2.5 5.7-1.5 7.3zm2.7 10.5c0 2.4-3.6 2.4-3.6 0s3.6-2.4 3.6 0zm-17.5 0c0 2.4-3.6 2.4-3.6 0s3.6-2.4 3.6 0z"/></g>`,
  antigravity: `<defs><linearGradient id="ag_b" x1="28" y1="205" x2="225" y2="55" gradientUnits="userSpaceOnUse"><stop offset="0%" stop-color="#3186FF"/><stop offset="48%" stop-color="#3186FF"/><stop offset="100%" stop-color="#749BFF"/></linearGradient><radialGradient id="ag_g" cx="44" cy="112" r="105" gradientUnits="userSpaceOnUse"><stop offset="0%" stop-color="#00B95C"/><stop offset="55%" stop-color="#00B95C" stop-opacity=".85"/><stop offset="100%" stop-color="#00B95C" stop-opacity="0"/></radialGradient><radialGradient id="ag_y" cx="102" cy="48" r="82" gradientUnits="userSpaceOnUse"><stop offset="0%" stop-color="#FFE432"/><stop offset="55%" stop-color="#FBBC04" stop-opacity=".85"/><stop offset="100%" stop-color="#FBBC04" stop-opacity="0"/></radialGradient><radialGradient id="ag_r" cx="204" cy="72" r="96" gradientUnits="userSpaceOnUse"><stop offset="0%" stop-color="#FC413D"/><stop offset="55%" stop-color="#FC413D" stop-opacity=".85"/><stop offset="100%" stop-color="#FC413D" stop-opacity="0"/></radialGradient></defs><path d="M205.15 212C215.82 220 231.82 214.67 217.15 200C173.15 157.33 182.49 40 127.82 40C73.15 40 82.49 157.33 38.49 200C22.49 216 39.82 220 50.49 212C91.82 184 89.15 134.67 127.82 134.67C166.49 134.67 163.82 184 205.15 212Z" fill="url(#ag_b)"/><path d="M205.15 212C215.82 220 231.82 214.67 217.15 200C173.15 157.33 182.49 40 127.82 40C73.15 40 82.49 157.33 38.49 200C22.49 216 39.82 220 50.49 212C91.82 184 89.15 134.67 127.82 134.67C166.49 134.67 163.82 184 205.15 212Z" fill="url(#ag_g)"/><path d="M205.15 212C215.82 220 231.82 214.67 217.15 200C173.15 157.33 182.49 40 127.82 40C73.15 40 82.49 157.33 38.49 200C22.49 216 39.82 220 50.49 212C91.82 184 89.15 134.67 127.82 134.67C166.49 134.67 163.82 184 205.15 212Z" fill="url(#ag_y)"/><path d="M205.15 212C215.82 220 231.82 214.67 217.15 200C173.15 157.33 182.49 40 127.82 40C73.15 40 82.49 157.33 38.49 200C22.49 216 39.82 220 50.49 212C91.82 184 89.15 134.67 127.82 134.67C166.49 134.67 163.82 184 205.15 212Z" fill="url(#ag_r)"/>`,
};

export function hasProviderLogo(raw: string | null | undefined): boolean {
  return Object.prototype.hasOwnProperty.call(RAW_MARKS, PROVIDER_KEY(raw));
}

let uidSeq = 0;

function scopeSvgIds(svg: string): string {
  if (!svg.includes('id="')) return svg;
  const tag = `_${++uidSeq}`;
  return svg
    .replace(/\bid="([^"]+)"/g, (_, id: string) => `id="${id}${tag}"`)
    .replace(/url\(#([^)]+)\)/g, (_, id: string) => `url(#${id}${tag})`);
}

@Component({
  selector: 'swarm-provider-logo',
  standalone: true,
  changeDetection: ChangeDetectionStrategy.OnPush,
  styles: [':host { display: contents; }'],
  template: `<span style="display:contents" [innerHTML]="svg()"></span>`,
})
export class ProviderLogoComponent {
  private readonly sanitizer = inject(DomSanitizer);

  readonly provider = input<string | null | undefined>(null);
  readonly chip = input<boolean>(false);

  readonly svg = computed<SafeHtml>(() => {
    const key = PROVIDER_KEY(this.provider());
    const raw = RAW_MARKS[key];
    if (!raw) return '';
    const scoped = scopeSvgIds(raw);
    if (this.chip()) {
      const d = DISCS[key];
      if (!d) return '';
      const mark = d.mark ? scoped.replace(/fill="#(?:000|D97757)"/gi, `fill="${d.mark}"`) : scoped;
      const html = `<svg class="plogo pdisc" aria-hidden="true" xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><circle cx="32" cy="32" r="31" fill="${d.disc}" stroke="${d.ring}" stroke-width="2"/><g transform="translate(8 8) scale(0.1875)">${mark}</g></svg>`;
      return this.sanitizer.bypassSecurityTrustHtml(html);
    }
    const bare = scoped.replace(/fill="#000"/g, 'fill="currentColor"');
    const html = `<svg class="plogo" aria-hidden="true" xmlns="http://www.w3.org/2000/svg" viewBox="0 0 256 256">${bare}</svg>`;
    return this.sanitizer.bypassSecurityTrustHtml(html);
  });
}
