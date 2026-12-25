import { vi } from 'vitest';

/** jsdom has no blob addresses. A class of its own, so `vi.unstubAllGlobals()` leaves the real `URL` as it was. */
export function stubBlobAddress(): void {
  vi.stubGlobal('URL', class extends URL {
    static override createObjectURL = () => 'blob:test';
    static override revokeObjectURL = () => undefined;
  });
}
